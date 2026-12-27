# IndexedDB Core Verification

Verified candidate: functional commits `68706c00778aa87879bd9d8e39149637d29654c3` (direct write-through revamp) and `fd4eba15b62a4a327593a04600457b8dd55baa45` (metadata buffer before live-link attach, head) on branch `feat/direct-write-through-persistence`, declaring version `0.27.1` in `package.json`, both `package-lock.json` root entries and `src/manifest.json`. This document is a docs/evidence follow-up on that head; the production and test tree it describes is exactly `fd4eba1`.

## Environment

- OS: Microsoft Windows 11 Professionnel, version 10.0.22631, build 22631 (x64).
- Runtime: Node.js `v24.22.2`; Python `3.13.12`; Playwright `1.59.0`.
- Browser: Chromium `153.0.8010.12` from the installed Playwright `chromium-1243` layout, headless mode. Local executable path: `%LOCALAPPDATA%\ms-playwright\chromium-1243\chrome-win64\chrome.exe`. Verifiers that require the installed full Chromium auto-discover this executable (`test/browser_finder.py`) when `--executable`/`--executable-path` is omitted.
- Evidence root for the final sweep: `%TEMP%\opencode\evidence-0271` (artifacts JSON) and `%TEMP%\opencode\logs-0271` (verifier logs and `sweep-summary.txt`). Earlier individual verifier runs and logs were also retained under `%TEMP%\opencode\evidence` and `%TEMP%\opencode\*.log`; all are manually removable scratch evidence.

## What this candidate verifies

- IndexedDB (`infinitabs-core`) schema version 2 is the primary operational store for sessions, logical tabs, groups, order labels, live links and shadow bookkeeping. The active schema has stores `meta`, `sessions`, `nodes`, `liveLinks`, `nativeGroupLinks`, `shadowLinks`, `shadowContainers`, `exportOutbox`, `bookmarkInbox` and `shadowConflicts`; `opJournal` is removed.
- Every accepted action or native event commits its complete logical effect atomically to primary records in one strict IndexedDB transaction (`src/core/atomic-write-set.js`) before the action resolves or destructive native work runs. Metadata events that arrive while a new tab is still importing/mounting are buffered and applied after attach commit without loss (`fd4eba1`). Repository caches and domain events update only after commit; failed writes roll back every record and emit no optimistic/corrective events.
- Nodes use two-phase temporary negative labels then final positive labels inside that single transaction so swaps and relabels never collide with the unique `byContainerLabel` index; pure relabel maintenance preserves revisions and creates no outbox churn.
- Live-tab metadata commits at event time directly to node and live-link records; unmount commits an atomic live-link detach transaction before `chrome.tabs.remove`, aborts native close on failed detach, batches multi-tab closes in one native remove call, and repairs a still-open tab's link after a failed close. Close, unmount and session switch perform zero metadata catch-up writes and expose no legacy `commitLiveMetadataCheckpoint(s)`, `clearUnmountPending`, `saveTabsBeforeUnloading`, `unmountPending` or `materializePending` APIs/fields.
- Opening a 0.26.x version 1 profile upgrades atomically inside `versionchange`: durable `opJournal` write sets are folded in `seq` order (including two-phase node label swaps), legacy `unmountPending` fields are stripped from existing and migrated `liveLinks`, obsolete `lastAllocatedSeq`/`lastMaterializedSeq` meta rows are deleted, and `opJournal` is removed. A corrupt journal row aborts the upgrade without applying partial primary writes and leaves the database at version 1.
- Smart Bookmark Shadow remains deferred, coalesced and batched with persistent IndexedDB outbox/inbox metadata, crash-resilient coordinator restart, idempotent acknowledgement and conservative conflict resolution. Disabling shadow makes zero bookmark API calls across hot paths, switches and unmounts; the three remote-startup legacy migration and shadow-restore paths remain verified.
- Logical tab/session identities remain stable UUID `logicalId`/`sessionId` values; bookmark IDs exist only in shadow mappings and native tab IDs only in transient live-link mappings. Sidebar reads remain bounded (`GET_SESSION_META` + paged `GET_CONTAINER_PAGE`) with incremental `LOGICAL_NODES_CHANGED` deltas, bounded DOM rows and lazy group hydration.
- The real MV3 service worker path uses static ES-module imports (no runtime dynamic `import()` job for the core modules); Smart Bookmark Shadow enabled/disabled behavior is exercised by real browser bookmark APIs.

## Node and Python suites

| Command | Result | Notes | Evidence |
| --- | --- | --- | --- |
| `node test/run_core_tests.mjs` | **353 passed, 0 failed** (20 files, 1 batch) | Deterministic runner over `test/core/*.test.mjs`; includes `direct-write-through.test.mjs`, static cutover guard in `background-runtime.test.mjs`, direct repository failure/crash/action-time tests, live-tab/session zero-close-write tests, legacy migration tests, shadow coordinator tests and the small-scale 8x-scale benchmark smoke. | `%TEMP%\opencode\core_fix_precommit.log` |
| Legacy Node scripts (14 from `.github/workflows/movement-regressions.yml`) | **14/14 scripts passed** | `test_move_logical_tabs.js`, `test_move_group_feedback.js`, `test_active_tab_sync.js`, `test_switch_session.js`, `test_add_new_tab.js`, `test_history_switch.js`, `test_sidebar_quick_drag.js`, `test_sidebar_autoscroll.js`, `test_chrome_tabs_create.js`, `test_group_folder_resolution.js`, `test_group_removal_classification.js`, `test_group_metadata_interleavings.js`, `test_group_lifecycle_fixture.js`, `test_startup_restore.js`. | shell logs retained during candidate run |
| `python -B -m unittest discover -s test -p 'test_*.py'` | **49 tests OK** | Python mount/movement/helper oracles and release packaging consistency tests. | `%TEMP%\opencode\unittest.log` |

## Real Chromium verifiers

All 18 scripts from `.github/workflows/movement-regressions.yml` were run sequentially on the 0.27.1 candidate against the installed Chromium 1243 layout. Full logs and JSON artifacts are retained under `%TEMP%\opencode\logs-0271` and `%TEMP%\opencode\evidence-0271`.

| Verifier | Result | Verified scope and checks | Artifact |
| --- | --- | --- | --- |
| `verify_indexeddb_core.py` | PASS | 6 real IndexedDB flows: v2 schema (no `opJournal`) + unique index + strict rollback + invalid durability rejection; action-time direct visibility from a second connection + fresh repository reload/outbox resume; worker kill immediately after action with committed primary rows and zero replay writes; v1→v2 `opJournal` drain migration including swapped labels, coalesced outbox delete, watermark removal and `unmountPending` stripping; corrupt journal migration rejection with version 1 + journal rows intact; page kill after action and fresh-page recovery. | `evidence-0271\verify_indexeddb_core.json` |
| `verify_logical_repository.py` | PASS | 6 flows: concurrent labels/outbox sequence allocation (50 receipts, 39 root nodes, unique labels/outbox seqs, meta watermark max), worker kill after action-time metadata commit with fresh repository reload and outbox resume, 4,002-item bounded page queries, injected direct transaction failure rollback + retry event, import plan outbox replacement, 150-child cross-session group move committed in one strict transaction with two-phase node puts and zero child outbox rows. | `evidence-0271\verify_logical_repository.json` |
| `verify_relabel_atomicity.py` | PASS | 2 flows: multi-node relabel writes all changed nodes/session/new outbox row in one strict transaction with no existing outbox churn or revision change; worker kill immediately after relabel resolves leaves exact committed order/labels/outbox and fresh repository reload performs zero replay writes. | `evidence-0271\verify_relabel_atomicity.json` |
| `verify_bookmark_gateway.py` | PASS **119/119 checks** | 7 scenarios: real `chrome.bookmarks` snapshots/reads, error context/pre-removal helper, real moves forward/backward/cross-boundary, update-in-place preserving bookmark ID, real Chrome bookmark events, `getSubTree` only when explicitly invoked, delete cleanup. | `evidence-0271\bookmark-gateway-*` |
| `verify_bookmark_shadow.py` | PASS **89/89 checks** | 13 scenarios: initial mirror, in-place metadata, moves/groups, external edit inbox, disable zero bookmark calls + re-enable reconcile, external delete conflict, fresh import, real IndexedDB coordinator restart, in-flight disable cancellation, external reorder reconcile, critical completion/conflict preservation, restore cancellation orphan reuse, importer rejection/idempotency. | `evidence-0271\bookmark-shadow-*` |
| `verify_repository_shadow_integration.py` | PASS **161/161 checks** | 14 scenarios over real repository + real IndexedDB + real Smart Bookmark Shadow: initial mirror, navigation/live/attach refresh, concurrent mutations, disable/re-enable zero calls, external edits/conflicts, external reorder, C-INT session delete/re-import, empty session mirror, restore from bookmarks fresh database zero initial writes, coordinator restart, group move/nested takeover, cache/mirror repair, moved session folder repair, external root move/delete repair. | `evidence-0271\repository-shadow-integration-*` |
| `verify_live_tab_sync.py` | PASS (`--headless`) | Real Chromium tabs/groups with real module copies: import, navigation metadata, move/order, mount/focus/unmount, group mapping, cross-window migration, sync/migration guards; bookmark write spy installed `True`, writes `0`, tree unchanged. | `%TEMP%\opencode\logs-0271\verify_live_tab_sync.py.log` |
| `verify_session_service.py` | PASS | 10 recorded flow groups (`lifecycle`, `switchSession`, `runtimeRouting`, `queries`, `restoreFailure`, `unmountFailure`, `crossSessionMove`, `crossSessionMoveClients`, `deltaSend`, `otherWindow`): real session binding/switch bridge cleanup, action-time metadata commit before switch, zero bookmark access and bounded query routing. | `evidence-0271\verify-session-service-*` |
| `verify_session_live_integration.py` | PASS **71/71 checks** | 8 scenarios: action-time metadata commit + atomic unmount detach with zero close-time catch-up (8), startup reconciliation direct writes without legacy markers (6), session switch bridge safety (12), cross-session native move (7), shadow enabled/disabled coexistence (20), failed native close direct link repair (6), switch failure rollback/retry (6), workspace restore live candidates (6). | `evidence-0271\session-live-integration-*` |
| `verify_indexeddb_live_flows.py` | PASS **41/41 checks** | Real extension service worker with bookmark spy: create, navigation, move, native group changes, unmount, mount, session switch/empty session, worker/extension reload and stable logical identity; enabled positive-control bookmark calls and shadow-disabled phase zero bookmark API calls of every kind; runtime manifest version equals `package.json` `0.27.1`. | `evidence-0271\indexeddb-live-flows-*` |
| `verify_legacy_migration.py` | PASS **10 checks** | Seeds a pre-IndexedDB profile with root under Other Bookmarks and referenced/unreferenced session folders, relaunches production background worker, verifies UUID sessions, rewritten window binding and adopted root with no duplicate under Bookmarks bar. | `evidence-0271\legacy-migration-*` |
| `verify_core_fault_injection.py` | PASS **4/4 scenarios** | 1) worker terminated immediately after action commit: primary rows already committed, fresh repo reads same state with zero replay writes; 2) injected abort mid-transaction after all puts: atomic rollback of node/liveLink/outbox, no events, retry commits once; 3) strict action `QuotaExceededError`: rejection keeps cache/store old, no events, retry commits monotonically; 4) unmount detach write failure aborts before native close, preserves link and retries with one strict liveLinks-only transaction. | `evidence-0271\verify_core_fault_injection.json` |
| `verify_sidebar_core_deltas.py` | PASS (`--headless`) | Real sidebar DOM/CSS over real IndexedDB repository/event bridge: 50,000-item bounded render (max DOM rows <= 62 bound <= 120, 4 pages all limit <= 200, 0 `getSubTree` calls, 9 deltas), single-row metadata/active/live deltas, delete row-only, search live-only rerun, cursor region seeks, group hydration cache cap and deep lazy hydration, unbound session clear. | `evidence-0271\sidebar-core-deltas-*` |
| `verify_sidebar_autoscroll.py` | PASS **51/51 flows** (`--headless`) | Real extension sidebar compact/URL/domain modes (17 flows each): visible/off-screen selection reveal, search navigation, live-only selection, collapsed group locate/expand, hidden tree stationary, popup nearest-edge scrolling; seeded through real shadow import path. | `evidence-0271\sidebar-scroll-*` |
| `verify_search_highlight.py` | PASS | Light/dark contrast and forced-colors checks across sidebar, sidebar Recent and popup switcher search fields. | `evidence-0271\search-highlight-*` |
| `verify_bookmark_shadow_settings.py` | PASS **174/174 checks + manifest 11/11** | 12 Options UI stub/e2e scenarios including zero-call disable toggle, delay clamping/minute conversion, sync-now flush, restore from real bookmarks, conflict choices; manifest permissions include `unlimitedStorage` and version matches package. | `evidence-0271\bookmark-shadow-options-*` |
| `verify_options_checkbox.py` | PASS | Real Options page defaults, persistence and reload for word session names, history size 50, select last active checkbox; screenshot retained. | `evidence-0271\verify-options-checkbox-*` |
| `verify_mru_switcher.py` | PASS **full default flows** (`--headless`) | Real MRU sidebar/popup, shared row layouts, gesture/release barriers, hotkey settings, Recent navigation/search/IME/scope, recovery, large history paging, worker restart and browser-process restart identity/visit retention; bookmark checkpoints at zero. Guarded native global-shortcut input was not run (`native_shortcuts` untested). | `evidence-0271\mru-qa-*` |

### Fault-injection and evidence boundaries

- Scenario 1 terminates the module worker immediately after the action promise resolves, then reads primary records through an independent connection and reloads with a fresh repository; no close/unmount/switch path runs. Scenario 2/3 inject failures into the real IndexedDB transaction wrapper at the transaction boundary (mid-scope abort after submitted writes, and pre-open `QuotaExceededError`); these are page/worker and transaction-level fault injections, not an OS-level `taskkill /F` of the browser process.
- Scenario 4 injects a `QuotaExceededError` DOMException on the strict unmount detach write; this verifies the supported strict-durability failure path and abort-before-native-close behavior, not the separate engine `DurabilityUnverifiableError` path.
- Real Chromium v1→v2 migration is verified with a freshly seeded legacy database under IndexedDB; migration of an actual long-lived user profile beyond the seeded fixture remains a release-time manual check before broad rollout.
- `verify_live_tab_sync.py` uses a disposable extension copy with a no-op background worker and real tabs/groups APIs; `verify_session_live_integration.py` and `verify_session_service.py` use disposable unpacked copies with isolated harness pages and real browser windows.

## Operation-count benchmark evidence

Updated evidence file: `test/verification/indexeddb-benchmark-results.json` (schemaVersion 2, generated for 0.27.1 candidate head `fd4eba1`). Both CI-scale runs passed all invariants:

| Run | Parameters | Result |
| --- | --- | --- |
| CI smoke baseline | `node test/benchmark_logical_store.mjs --n 20000 --live 20 --operations 1500 --json` | All invariants passed; duration 555.81 ms informational; direct action metadata scenario 1,500 direct write transactions (1 per action), ~4.0 store calls/item and 1 node + 1 outbox upsert per action; 1500 relabel events; 0 journal/materialization transactions. |
| CI smoke 4x scale | `node test/benchmark_logical_store.mjs --n 80000 --live 20 --operations 1500 --json` | All invariants passed; duration 613.20 ms informational; direct action metadata scenario 1,500 direct write transactions, ~4.0 store calls/item; 1500 relabel events; 0 journal/materialization transactions; cross-N work bounded. |
| Manual 1,000,000-row run | not rerun on direct-write candidate | Explicitly deferred in the evidence JSON; the historical pipeline-era 1M result is superseded. Real Chromium IndexedDB 1M-node latency/memory and large-bookmark export profiling remain deferred. |

The benchmark uses a test-only in-memory `ScalableMemoryDriver` (mirroring v2 schema/key/index/transaction semantics) wrapped by `CountingStoreProbe` around the real direct-write `LogicalRepository`; it measures algorithmic operation counts rather than Chromium B-tree/disk latency. The committed smoke gate `test/core/large-scale-benchmark.test.mjs` runs the N=20,000 and N=80,000 invocations and asserts all scenario invariants and bounded growth.

## Superseded legacy bookmark-primary browser harnesses

The following files remain in the repository for historical reference but are not part of the candidate CI sweep because they assert behavior deliberately removed by the original redesign. Equivalent repository-backed journeys are covered by the passing verifiers above.

| Legacy harness | Why superseded | Repository-backed replacement evidence |
| --- | --- | --- |
| `test/verify_move_logical_tabs.py` | Asserts bookmark IDs as canonical order/identity and logical IDs regenerating on move; calls legacy full-session snapshots and reads bookmark subtrees as state. | `verify_indexeddb_live_flows.py` create/move/native-group/mount flows; `verify_live_tab_sync.py`; `verify_session_live_integration.py` cross-session move; `verify_sidebar_autoscroll.py`; Node `test_move_logical_tabs.js` and live-tab-sync suite. |
| `test/verify_mount_logical_tabs.py` | Same bookmark-ID-oriented mount oracle and full-session snapshot assumptions. | `verify_indexeddb_live_flows.py` mount/unmount and `verify_sidebar_autoscroll.py` click/unmount/delete flows; Node live-tab-sync mount tests. |
| `test/verify_group_lifecycle.py` | Treats bookmark folder titles/IDs as group identity and expects bookmark-folder reload semantics; redesign stores group metadata in IndexedDB with native group links and shadow folders only as optional mirror. | `verify_indexeddb_live_flows.py` native group change; `verify_live_tab_sync.py` group flows; Node `group_lifecycle_fixture.js` and group suites; `verify_repository_shadow_integration.py` group mirror flows. |
| `test/verify_active_tab_reload.py` | Expects worker/extension reload to regenerate logical IDs and switch sessions by waiting for bookmark-based full state. | `verify_indexeddb_live_flows.py` worker/extension reload and session switch checks; `verify_session_live_integration.py` switch/rollback; `verify_sidebar_autoscroll.py`. |
| `test/verify_startup_restore.py` | Seeds legacy `windowToSession` bookmark folder IDs and expects bookmark-based state reconstruction. | Node `test_startup_restore.js` (24 repository-backed subprocess cases), `verify_session_live_integration.py` startup direct reconciliation and workspace restore scenarios, `verify_mru_switcher.py` real browser-process restart flow. |
| `test/verify_new_empty_session.py` | Verifies saved-tab state by reading bookmark folder children against legacy full-session snapshots. | `verify_indexeddb_live_flows.py` `CREATE_EMPTY_SESSION` and switch-back checks, plus sidebar new-session unit/UI coverage. |
| `test/verify_locate_button.py`, `test/verify_show_live_only_btn.py`, `test/verify_delete_mounted.py` | Legacy file:// mock/HTML harnesses or empty stubs based on pre-redesign sidebar protocol. | `verify_mru_switcher.py` restored sidebar toolbar/current-navigation/live-only/row-control flows, `verify_sidebar_autoscroll.py`, and `verify_sidebar_core_deltas.py`. |

## Release version bookkeeping

The functional commits `68706c0` and `fd4eba1` set `0.27.1` consistently in `package.json`, both `package-lock.json` root entries and `src/manifest.json`; real Chromium `verify_indexeddb_live_flows.py` and `verify_bookmark_shadow_settings.py` assert runtime manifest version equals package version. Release ZIP packaging (`scripts/package_release.py --tag v0.27.1`) was not run on this branch; its return trigger is a release-publication request after review/merge.

## Deferred and untested items

- Firefox and Safari are not supported or tested; Edge and other Chromium-based browsers are unverified; no non-Windows local browser run was performed. The GitHub Actions Ubuntu 24.04 workflow (`.github/workflows/movement-regressions.yml`) was not executed locally; return trigger is the first pushed PR/manual workflow dispatch.
- Guarded native global shortcut input (`verify_mru_switcher.py --native-hotkeys`) was not run because it requires a foreground-accessible Windows QA window; the default real-Chromium MRU flows passed and `native_shortcuts` is recorded as untested.
- The manual 1,000,000-row in-memory benchmark was not rerun on 0.27.1; real Chromium 1M-node IndexedDB scale and large bookmark serialization profiling remain deferred.
- Real copied-profile `Bookmarks`-only restore across a closed browser process is deferred; see [`bookmark-shadow.md`](bookmark-shadow.md). Same-process fresh-database restore and real Chrome bookmark import/restore paths are verified by `verify_repository_shadow_integration.py` and `verify_bookmark_shadow.py`.
- Legacy bookmark-primary browser harnesses listed above are intentionally superseded and were not run in the final sweep.

## 0.27.2 recent-tabs and MRU complexity candidate

Functional candidate: `bde578956bcc82fde7c3bc0a8b9059c49f0f86d3` (`perf(mru): bound recent-tabs complexity and add regression coverage`) on branch `perf/recent-tabs-complexity`, declaring version `0.27.2` consistently in `package.json`, both `package-lock.json` root entries and `src/manifest.json`. A comment-only complexity-notation repair and this verification documentation update follow the functional candidate on the branch; the runtime and test tree remain equivalent to `bde5789`.

### Scope of the 0.27.2 candidate

- Deletion-recovery capture checks the captured consent receipt and epoch before hydrating recency or reading node metadata, and uses the O(1) `RecencyStore` visit lookup when recovery is permitted. Refused capture paths therefore avoid reading recency or node metadata.
- MRU session-name resolution calls `getSession` only for distinct working-set session IDs, with `listSessions` retained as the compatibility fallback.
- `LogicalRepository` deletion live-link cleanup uses the logical-to-native live-link map plus the plan overlay instead of scanning all live records.
- Batched unmount close deduplication uses a `Set`, reducing the repeated linear `Array.some` candidate check to O(M) work instead of O(M^2).
- Native move synchronization uses `linksByLogicalId` and `Set` lookups for moved-window live links and moved native IDs.
- `MruService.query` builds current-first pages without `Array.unshift` front shifts.
- Focused regression tests cover these complexity and behavior boundaries.

### Environment and evidence for 0.27.2

Windows 11 Professionnel version `10.0.22631` (x64), Node.js `v24.22.2`, Python `3.13.12`, Playwright `1.59.0` and Chromium `153.0.8010.12` from the installed Playwright `chromium-1243` layout, matching the 0.27.1 environment above. Evidence root: `%TEMP%\opencode\evidence-0272`. All browser runs used disposable profiles and extension copies only; no production extension storage was used and no build outputs were written into the repository.

### Node and Python suites (0.27.2)

| Command | Result | Notes |
| --- | --- | --- |
| `node test/run_core_tests.mjs` | **357/357 tests passed** (20 files) | Baseline 353 plus 4 new core regression tests. |
| Complete MRU Node suite | **127/127 tests passed** (8 files) | Baseline 123 plus 4 new MRU regression tests. |
| `python -B -m unittest discover -s test -p 'test_*.py'` | **49/49 tests passed** | Python mount/movement helper and packaging consistency tests. |
| Legacy Node regression scripts from `.github/workflows/movement-regressions.yml` | **14/14 passed** | Per-script logs retained under `%TEMP%\opencode\evidence-0272\test_*.js.log`. |

No Node or Python suite logs were retained under `%TEMP%\opencode\evidence-0272`; their totals are recorded from the candidate run. The legacy Node script logs are retained there.

### Real Chromium verifiers (0.27.2)

| Verifier | Result | Verified scope | Artifact |
| --- | --- | --- | --- |
| `verify_live_tab_sync.py --headless` | PASS | Real Chromium live-tab sync flows on the 0.27.2 candidate. | no retained artifact file under `evidence-0272` |
| `verify_session_live_integration.py` | PASS **71/71 checks across 8 scenarios** | Session/live integration flows re-run on the 0.27.2 candidate. | `%TEMP%\opencode\evidence-0272\session-live\session-live-integration-1798212249-81364-p3s_2x7e\evidence.json` |
| `verify_indexeddb_live_flows.py` | PASS **41/41 checks** | Real extension service worker and IndexedDB live flows on the 0.27.2 candidate. | `%TEMP%\opencode\evidence-0272\indexeddb-live\indexeddb-live-flows-zo2laq4v\evidence.json` |
| `verify_mru_switcher.py --headless` | PASS **17 flows**, 0 worker console errors, 0 page errors, bookmark-call checkpoints empty | Real MRU sidebar/popup flows; guarded `--native-hotkeys` was not run. | `%TEMP%\opencode\evidence-0272\mru\mru-qa-gaern874\evidence.json` |

### Limits and deferred follow-ups (0.27.2)

- No real Chromium 1,000,000-node IndexedDB or latency-scaling benchmark was run for 0.27.2. The algorithmic reductions rest on structural unit/regression evidence plus the functional and real Chromium checks listed above, not on a new real-browser scale measurement.
- Guarded native global shortcut input (`verify_mru_switcher.py --native-hotkeys`) remains untested.
- Optional larger follow-ups left out of scope: batched `getNodesByIds` `readMany` transaction, per-window/per-session live-link indexes, bounded `nativeGroupLinks` index and event-driven MRU catalog invalidation.

## 0.27.3 sidebar Live Only group visibility candidate

Functional candidate: `acbe782a06acc490ce78602634f1f336f2319b62` (`fix(sidebar): keep Live Only groups visible when collapsed or unhydrated (0.27.3)`) on branch `fix/sidebar-group-visibility`, based on `v0.27.2` (`6b7fac0624747b245a37c5ce02584e125bd42197`). This is one patch fix increment from `0.27.2` to `0.27.3`, applied consistently to `package.json`, both `package-lock.json` root entries and `src/manifest.json`; a documentation-only verification commit follows the functional candidate without another version bump.

### Scope of the 0.27.3 candidate

- `SidebarSessionView` group flattening now routes through `#flattenGroupNode` and `#isContainerComplete` (`src/sidebar-session-view.js`). In Live Only, a collapsed or unhydrated group header is retained until a complete loaded child container proves the group has no mounted descendants; fully hydrated saved-only groups still hide, and hidden groups consume no virtual rows. Normal-mode virtual spans and row accounting are unchanged.
- Visibility probing traverses only cached loaded containers from `containers`/`rowsByLogicalId`, bounded by `maxCachedItems` plus loaded pages and never by total logical items N. `#flattenContainerForSingle` uses the same group-node helper for trim accounting in Live Only.
- Four deterministic Node regressions in `test/sidebar-core-view.test.mjs` cover collapsed Live Only headers and expansion, six groups exceeding the four-fetch hydration budget, a newly upserted background group before child hydration, and a fully hydrated saved-only group remaining hidden.
- Added real Chromium verifier `test/verify_sidebar_group_visibility.py` and wired it into `.github/workflows/movement-regressions.yml` beside the existing sidebar Chromium checks.

### Environment and evidence for 0.27.3

Windows 11 Professionnel `10.0.22631` (x64), Node.js `v24.22.2`, Python `3.13.12`, Playwright `1.59.0`, Chromium `153.0.8010.12` from the installed Playwright `chromium-1243` layout. Evidence root: `%TEMP%\opencode\sidebar-group-visibility-20261227-150001`; all browser runs used disposable profiles under that root and no build outputs were written into the repository.

### Red evidence before the fix

- Node: `node --test test/sidebar-core-view.test.mjs` on the unfixed `src/sidebar-session-view.js` produced **33 pass / 3 fail**; the failures were the collapsed Live Only header vanishing, unhydrated group `live-g4` missing beyond the hydration budget, and a newly upserted `background-group` header missing before child hydration.
- Real Chromium baseline (`HEAD` `6b7fac0` source exported read-only to `baseline\src`): `python -B test/verify_sidebar_group_visibility.py --headless --artifacts-dir ...\before-fix-verifier --extension-dir ...\baseline\src` failed `live_only_collapse_expand` because the collapsed group header disappeared (evidence: `%TEMP%\opencode\sidebar-group-visibility-20261227-150001\before-fix-verifier\live_only_collapse_expand\evidence.json` and `failure.png`); `normal_collapse_expand` passed. An exploratory baseline run also recorded only 4 of 6 pre-existing Live Only headers visible after toggling Live Only (`%TEMP%\opencode\sidebar-group-visibility-20261227-150001\probe-live-pre\results.json`).

### Green evidence on 0.27.3

| Command | Result | Notes / artifact |
| --- | --- | --- |
| `node --test test/sidebar-core-view.test.mjs` | **36/36 passed** | 32 baseline plus 4 new Live Only group visibility regressions; rerun on `acbe782`. |
| `node test/run_core_tests.mjs` | **357/357 passed** across 20 files | Run before the version-only metadata change; runtime core files are unchanged by this fix. |
| `python -B -m unittest discover -s test -p 'test_*.py'` | **49/49 passed** | Rerun on `acbe782` after version bump. |
| `python -B test/verify_sidebar_group_visibility.py --headless --artifacts-dir ...\final-0.27.3-group-visibility` | **PASS 4/4 flows** | `normal_collapse_expand`, `live_only_collapse_expand`, `live_only_existing_groups`, `live_only_new_background_group`; final evidence `%TEMP%\opencode\sidebar-group-visibility-20261227-150001\final-0.27.3-group-visibility\summary.json` and per-flow `evidence.json`/PNG files. |
| `python -B test/verify_sidebar_core_deltas.py --headless --artifacts-dir ...\sidebar-core-deltas` | **PASS** | DOM rows max 62 <= bound 62 (<= 120), 4 pages all limit <= 200, 0 `getSubTree` calls, 9 deltas, all 11 flows passed; ran on code-identical source before the version-only metadata edit. |
| `python -B test/verify_sidebar_autoscroll.py --headless --artifacts-dir ...\sidebar-autoscroll` | **PASS 51/51 flows** | compact/url/domain 17 flows each including `locate-collapsed-group`; ran on code-identical source before the version-only metadata edit. |
| `python -B test/verify_mru_switcher.py --headless --artifacts-dir ...\mru-switcher` | **PASS default flows** | Full MRU browser checks passed on a rerun after one transient popup-navigation timeout in the first run on the same source; guarded `--native-hotkeys` remains untested. |

### Limits and deferred items (0.27.3)

- The fix targets the bounded sidebar group visibility predicate in Live Only; the collapsed state remains transient in sidebar memory as before, and group visibility still requires knowing the loaded child page to hide a saved-only group. Group rows beyond the loaded page follow the existing bounded hydration behavior.
- Platform and deferred boundaries are unchanged from 0.27.2: Firefox/Safari unsupported, Edge/other Chromium unverified, Ubuntu CI workflow not run locally, guarded native shortcut input unverified, real Chromium 1M-node scale and large-bookmark profiling deferred, and closed-process copied-profile bookmark-only restore deferred.
- Release packaging was not run on the candidate branch; `python -B -m unittest discover -s test -p test_release_package.py` passed 26/26 tests on the 0.27.3 version metadata.

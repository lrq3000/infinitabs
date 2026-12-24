# InfiniTabs Core Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make IndexedDB the durable operational store for all sessions and logical tabs, keep live tabs as temporary native attachments to persistent logical records, and maintain optional, identity-preserving bookmark mirrors through a batched Smart Bookmark Shadow.

**Architecture:** Persistent logical records, hierarchical group containers, order-maintenance labels, and an IndexedDB composite order index replace the bookmark-backed logical session model. A live-association store maps native tabs to logical records without loading unmounted items. The bookmark system remains an import/export, recovery, interchange, and optional shadow mechanism—not the hot-path store.

**Tech Stack:** Chrome Manifest V3 extension, JavaScript ES modules, IndexedDB (including `unlimitedStorage` and strict transaction durability where appropriate), Chrome `tabs`, `tabGroups`, `windows`, `bookmarks`, `storage`, and `runtime` APIs, Node built-in test runner, and Playwright Chromium integration tests.

**Spec:** This document is simultaneously the handoff, domain specification, architecture record, and implementation plan. Sections 1–9 contain the binding design. Sections 10–13 contain the execution plan and verification gates.

---

## Part I — Handoff and binding decisions

### 1. Receiving-agent orientation

You are implementing a replacement for InfiniTabs’ core tab/session management model. A future agent must be able to understand this document without reading the brainstorming transcript. Do not start by patching `reloadSessionAndPreserveState` again. The point of the redesign is to remove the need for that operation on ordinary paths.

**Stage at handoff:** Architecture and implementation plan only. No IndexedDB production implementation exists yet. The design below has user-approved direction; implementation details marked as defaults in this document are specified defaults that later tasks implement and test.

**User-approved decisions:**

1. IndexedDB replaces bookmarks as the primary persistent operational store.
2. Every session is mirrored to bookmarks by default when Smart Bookmark Shadow is enabled.
3. Smart Bookmark Shadow is enabled by default and can be disabled globally. Disabling it must stop all bookmark writes and automatic bookmark-driven state changes, and the user forfeits its benefits by choice.
4. External bookmark behavior follows the recommended conservative policy: detect changes; apply nonconflicting content changes to unmounted logical items; preserve unrelated external bookmark edits during local export; require confirmation for destructive whole-session replacement and for policies that would delete logical data.
5. The extension remains a pure WebExtension. Do not add native messaging, a native companion, a local daemon, or a dependency on custom cross-device software.
6. Keep the existing InfiniTabs bookmark root and one session subfolder per session in the shadow layout. Group folders remain group containers inside the session folders.
7. Preserve the valuable property that navigation updates the same bookmark URL/title in place when shadow export occurs. Do not replace bookmark folders or delete and recreate bookmarks as a normal synchronization mechanism.

**Document ownership and integration status:** This document is written on branch `docs/smart-bookmark-shadow-handoff`. It was written from a worktree based on local commit `249b2f846e2a29ce899d00a66ec4eedc6e5e481b`, whose production source is `origin/main` commit `e1e69f3edff439f769573f0f1a7426c09a243296` plus two local documentation-only commits. A future implementer must create their own fresh worktree from the then-current `main`, never reuse this worktree or operate in another agent’s worktree, and follow `AGENTS.md`.

### 2. Why this redesign exists

The original product intent is that logical tabs are durable objects and live tabs are temporary incarnations. The user’s goal is to manage arbitrarily large collections—potentially a million or more logical items—because the user’s attention is the limiting resource: at any moment they use roughly a handful of live tabs, while the remainder can be unmounted and kept as logical tabs without the memory cost of loaded pages.

Logical tabs must behave like tabs from the user’s perspective: focus or mount, unmount, move, reorder, group, ungroup, rename metadata, close/unload, switch sessions, and appear in the same sidebar with a clear live/unmounted indicator. The live indicator and current active highlight are distinct concepts; keyboard cursor and selection state must not be conflated with either.

The current implementation has drifted into using the bookmark tree as the mutable operational model and then reloading it after changes:

- Current production baseline (`e1e69f3`) has `loadSessionFromBookmarks` around `src/background.js:555` and `reloadSessionAndPreserveState` around line 739. The latter already uses `previousByBookmark` (`Map`) once per reload, so the current nested matching join is O(N), not the older O(N²) form. The full rebuild nevertheless remains O(N), generates new logical IDs, reloads bookmarks, and repairs runtime state.
- `onCreated` (`src/background.js`, current tab-listener section) creates a bookmark and then reloads the session. `onMoved` queries live tabs and bookmark children, moves the bookmark, then reloads the session. Group changes also call reload helpers.
- `notifySidebarStateUpdated` sends a full session object. `sidebar.js` compares all logical tabs in `haveTabsChanged`, re-sorts items in `renderSession`, and updates DOM for the loaded set.
- MRU’s `MruChromeAdapter.refreshCatalog` calls `chrome.bookmarks.getSubTree` and builds a bookmark-backed catalog. MRU currently keys identity by `bookmarkId`.
- Worker initialization binds windows by loading bookmark subtrees and importing live tabs. Therefore MV3 service-worker suspension can reintroduce session-sized work even when ordinary event handlers avoid it.

#### 2.1 The precise bookmark scalability argument

Bookmarks’ browser-side vector operations are not the main reason to leave the bookmark backbone. The decisive cost is Chromium’s bookmark persistence model:

1. Bookmark mutations call `BookmarkModel::ScheduleSaveForNode`, which schedules a save for the relevant `BookmarkStorage`.
2. `BookmarkStorage::kSaveDelay` is 2.5 seconds. Scheduling coalesces writes over time; it does not make each serialized save small.
3. `BookmarkStorage` encodes the relevant whole bookmark model (the local/syncable model or the account model) into a dictionary and then JSON, and writes it through the file writer.
4. Consequently, each coalesced serialization is O(N_storage), where N_storage can include bookmarks for all sessions and other bookmark content in that storage group—not just the one active session.

As InfiniTabs accumulates sessions, N_storage grows. Even with perfect vector algorithms and perfect coalescing, bookmark-backed hot-path persistence gets more expensive over time by construction. This is a structural mismatch with an “unbounded logical collection” goal. Source pointers are in Section 12.

Bookmarks remain valuable because they are human-readable, standard, visible to external tools, backed by Chromium’s bookmark backup/sync mechanisms, and survive removal and reinstallation of the extension. We preserve those benefits at the boundary through Smart Bookmark Shadow and explicit restore/import. We do not let their storage and API model dictate hot-path state.

### 3. Non-negotiable scope and constraints

- Pure WebExtension only. No native messaging, native binaries, localhost services, or custom sync applications.
- IndexedDB is the primary store for logical sessions, logical tabs, groups, order, revisions, live-association records, and shadow outbox/inbox state.
- `logicalId` is a UUID created once per logical object and retained for its lifetime. It is never regenerated after moving, grouping, mirroring, or normal reads. It is never derived from a bookmark ID.
- A native live tab is an attachment to a logical record. Multiple live attachments can reference the same logical record through separate rows in `liveLinks`, preserving the existing `liveTabIds` concept without an N-sized object.
- `bookmarkId` is only a shadow/interchange mapping stored in `shadowLinks` and `shadowContainers`. Bookmark mapping never determines `logicalId`.
- Smart Bookmark Shadow is enabled by default and mirrors every session. There is no default per-session opt-out. A global `enabled: false` setting disables all automatic shadow reads and writes.
- When Smart Bookmark Shadow is disabled, IndexedDB continues to work fully: sessions, MRU, mounting, unmounting, moving, grouping, restore within IndexedDB, and sidebar deltas do not depend on bookmarks.
- No maintained title/URL text-search index. Search is an on-demand, cancellable operation over containers or via explicit exports. MRU’s existing bounded visit history is not an N-sized search index.
- Live-state work must scale with M (live tabs) and the visible page cache size S, not with N (logical items). Common live operations must not call `bookmarks.getSubTree`, reload a session, or traverse all N nodes.
- Preserve algorithmic complexity care: prebuilt primary mappings are O(1) expected for ID lookups; ordered database index queries are O(log N + S); full ordered enumeration is O(N) and only for explicit operations such as export or restore.
- Preserve existing correctness mechanisms during adaptation: operation ownership (`LiveTabOwnership`), per-tab import protection, operation serialization, late native-event rechecks, bookmark `move()` pre-removal index semantics, native tab final-destination index semantics, and close-before-reload protections. Do not delete still-relevant comments or logging while replacing the underlying model.
- Keep all non-regenerable tests committed. Use disposable Chromium profiles for browser tests. Do not add production test backdoors.
- Do not bump version or edit unrelated files for the documentation commit. Runtime implementation milestones follow repository versioning rules separately.

---

## Part II — Domain model and IndexedDB design

### 4. Why the persistent structure is D + ordered index, not D + B

The user suggested D + B. The correct persistent structure is **D labels + an ordered database index**, with no `previousId` or `nextId` links on logical records.

- D (order-maintenance labels) gives a compact order value for every node. A midpoint insertion changes one node’s label when space permits.
- An IndexedDB unique composite index on `[containerId, label]` stores that order persistently and supports neighbor queries with cursors. The database’s own B-tree-like index replaces B’s linked pointers.
- B’s `prev`/`next` links would require updating several records per insertion and repairing links after partial failures or worker suspension. They also would not remove the numeric-rank problem. They are unnecessary once an ordered database index exists.
- Labels provide relative order but not numeric rank. That is acceptable because placement and sidebar rendering use containers and anchor labels, not global numeric indices. `indexInSession` is a derived display property, never stored as a dense field to renumber on every operation.

In the bounded sidebar/background page cache, an ordinary small array of at most S records is sufficient. Its size is bounded independently of N, so even an O(S) splice is bounded. Do not maintain an N-sized linked list in memory.

The labels and cache together provide:

- In-memory label computation: O(1) amortized for insertion after a known neighbor, with occasional local relabeling.
- IndexedDB read/write of a record and its index entry: expected O(log N) database-page operations.
- Container page query returning S items: O(log N + S) database work and O(S) transfer.
- Full enumeration for explicit export/restore: O(N), only when intentionally requested.

### 5. IndexedDB database and schema

**Database name:** `infinitabs-core`.

**Initial schema version:** 1.

**Driver configuration:** `LogicalStore` constructor accepts `{ databaseName = 'infinitabs-core', idbFactory = globalThis.indexedDB }`. Tests must pass unique database names and must never use the production name in test profiles.

Use one database with the following object stores. Store definitions are binding unless a schema-migration commit explicitly increments the database version.

#### 5.1 `meta`

`keyPath: 'key'`.

Stores schema/migration state and InfiniTabs bookmark root mapping:

- `{ key: 'schemaVersion', value: 1 }`.
- `{ key: 'coreMigration', value: { state: 'not-started'|'running'|'complete', version: 1, sessionsDone: string[], startedAt, completedAt } }`.
- `{ key: 'rootBookmarkFolderId', value: string | null }`.

Small user settings such as `bookmarkShadow` preferences remain in `chrome.storage.local`, with defaults listed in Section 7. Do not store N-sized data in `meta` or in a single large JSON value in `chrome.storage.local`.

`windowToSession` may remain in `chrome.storage.local` because it contains at most one entry per browser window (small and bounded by window count). After migration it maps window IDs to the new UUID `sessionId`, not to bookmark folder IDs. Its only source of truth after migration is `chrome.storage.local` plus the bound session record; do not also maintain an independent IDB copy.

#### 5.2 `sessions`

`keyPath: 'sessionId'` (`sessionId` is a UUID string).

Fields:

```text
sessionId: string
name: string                         clean display name, no windowId encoding required
createdAt: number
updatedAt: number
lastActiveLogicalId: string | null
lastBoundWindowId: number | null     advisory last binding, not live proof
logicalTabCount: number              non-group tab descendants, maintained by counter updates
rootItemCount: number                direct child nodes in root container (tabs + groups)
revision: number                     increments on session metadata changes
```

`sessionId` replaces the old bookmark-folder-ID session identity. `shadowContainers` maps the root container to its bookmark subfolder ID.

#### 5.3 `nodes`

`keyPath: 'logicalId'`.

One unified table for tab nodes and group nodes. A group node’s own `logicalId` is also the `containerId` of its children. The session root container ID is the session’s `sessionId` and is not itself a row in `nodes`.

```text
logicalId: string                    UUID
sessionId: string
kind: 'tab' | 'group'
containerId: string                  sessionId for root items; parent group logicalId otherwise
label: number                        positive safe integer order label within this container
revision: number                     increments on domain changes, never on pure relabel maintenance

// Tab-only fields (absent on groups)
url?: string
title?: string
favIconUrl?: string                  URL string only; do not persist favicon blobs for all tabs
createdAt?: number
updatedAt?: number

// Group-only fields (used when kind === 'group')
name?: string
color?: string
childCount?: number                  direct children in this group container
logicalTabCount?: number             non-group descendants for counters and page UI
```

Indexes:

- Unique `byContainerLabel` on key path `['containerId', 'label']`.
- Non-unique `bySessionId` on `sessionId` for session cleanup, recovery, and explicit session deletion (not hot-path placement).

Do not add `byUrl`, title, or text-search indexes. Do not store dense `indexInSession` or `indexInGroup`.

Counter invariants:

- Insert or delete a tab under group G updates G.childCount and G.logicalTabCount and its session’s `logicalTabCount` in the same IDB transaction. Depth is two (session → group → tab), so counter maintenance touches a bounded number of records.
- Insert or delete a group under root updates session.rootItemCount. Moving a group between containers updates direct parent counters and session counters accordingly.
- Counter fields are primary model counters used for page sizes and scroll estimates. They are maintained with the record change, never rebuilt on every read.

#### 5.4 `liveLinks`

`keyPath: 'nativeTabId'`.

Represents only live native attachments, so it contains about M records, not N.

```text
nativeTabId: number
logicalId: string
sessionId: string
windowId: number
nativeGroupId: number                -1 when ungrouped
lastKnownUrl: string
lastKnownTitle: string
lastKnownIndex: number
lastPersistedUrl: string             nodes row was materialized with this URL; maintained on disk
lastPersistedTitle: string           nodes row was materialized with this title; maintained on disk
unmountPending?: boolean             transient state, cleared or reconciled on startup
updatedAt: number
```

Indexes:

- Non-unique `byLogicalId` on `logicalId` (primary association lookup).
- Non-unique `byWindowId` on `windowId` (current-window live links and startup reconciliation).
- Non-unique `bySessionId` on `sessionId` (session-scoped live-only queries).

Do not index by URL. On startup, matching uses the small live association table and native live tabs, not all saved nodes.

`lastPersistedUrl` and `lastPersistedTitle` are durable-content markers: on disk they are updated only in the same materialization transaction that writes the corresponding values into the `nodes` record (or when values are verified already present in that materialized record). They let the materializer skip redundant `nodes` writes when content has not changed. They never replace journal durability: unmount safety comes from committing the latest metadata checkpoint into `opJournal`.

#### 5.5 `nativeGroupLinks`

`keyPath` on composite array `['windowId', 'nativeGroupId']` (`keyPath: ['windowId', 'nativeGroupId']`).

```text
windowId: number
nativeGroupId: number
sessionId: string
logicalGroupId: string
updatedAt: number
```

Index: non-unique `byLogicalGroupId` on `logicalGroupId`.

Do not store a second `bookmarkFolderId` field here: `shadowContainers` is the single authoritative mapping from a logical group container to its bookmark folder, preventing two mappings from diverging.

#### 5.6 `shadowLinks`

`keyPath: 'bookmarkId'`.

Maps bookmark nodes to logical nodes and stores the three-way merge base. One bookmark maps to one logical node in the mirror. Group folder bookmarks use the group node’s `logicalId`; session subfolder bookmarks use `shadowContainers` instead.

```text
bookmarkId: string
logicalId: string
kind: 'tab' | 'group'
baseTitle: string
baseUrl: string | null               null for folders
baseParentBookmarkId: string
lastExportedRevision: number
updatedAt: number
```

Indexes:

- Unique `byLogicalId` on `logicalId` (one shadow bookmark per mirrored logical node).
- Non-unique `byBaseParent` on `baseParentBookmarkId` for administrative maintenance only.

#### 5.7 `shadowContainers`

`keyPath: 'containerId'`, where `containerId` is the session root `sessionId` or a group node’s `logicalId`.

```text
containerId: string
bookmarkContainerId: string          session subfolder bookmark ID or group folder bookmark ID
baseOrderHash: string | null         hash of bookmark child IDs at last completed reconciliation
status: 'ok' | 'missing-folder' | 'conflict'
updatedAt: number
```

`baseOrderHash` is computed over the current bookmark child-ID sequence. For exact conflict diagnosis after a mismatch, read the bookmark children IDs again rather than trusting the hash for deletion decisions. A simple SHA-256 via `crypto.subtle` or a non-cryptographic digest with subsequent ID-list verification is acceptable; specify SHA-256 for new code.

#### 5.8 `exportOutbox`

`keyPath: 'logicalId'`. One coalesced record per dirty logical node or group node.

```text
logicalId: string
seq: number                          assigned from a monotonic counter in meta in the same transaction
operation: 'upsert' | 'delete'
nodeKind: 'tab' | 'group'
bookmarkId: string | null            existing mapped bookmark for update/delete; null for never-exported
dirtyContent: boolean
dirtyPosition: boolean
dirtyGroupMeta: boolean
anchorLogicalId?: string | null      latest semantic placement anchor for fast export path
positionRelation?: 'after' | 'before' | null
tombstone: { title: string, url: string | null, parentBookmarkId: string | null } | null
revision: number
```

Index: `bySeq` on `seq`.

Rules:

- Non-delete updates write an `upsert` record for `logicalId`, merging dirty flags (`old.dirtyContent || newContent`, etc.) and setting `revision` to the latest node revision and `seq` to the next counter value.
- A previously queued `upsert` followed by deletion becomes `operation: 'delete'` with the last mapped `bookmarkId` and base tombstone snapshot.
- An `upsert` with `bookmarkId === null` followed by deletion before any export simply removes the outbox record. Nothing was created in bookmarks, so nothing needs deletion.
- Pure order-label relabeling never creates or modifies outbox rows and never increments domain `revision`.
- Mounting and unmounting change `liveLinks`, not logical position or content by themselves. They do not create bookmark outbox work unless URL/title metadata also changed.

This design works even while Smart Bookmark Shadow is disabled. Outbox entries remain in IndexedDB with zero bookmark calls. The store contains at most one row per distinct dirty logical node, not one row per event, so repeated edits do not grow it indefinitely. On re-enable, the dirty flags and current node revisions already tell the exporter what to reconcile. On initial fresh disable (no previous mirror), outbox rows exist but are simply retained until the user either re-enables or explicitly clears shadow state. Provide an optional “Clear pending bookmark journal” only inside a confirmed “Forget bookmark shadow” action; it never touches bookmarks.

#### 5.9 `bookmarkInbox`

Stores bookmark events queued for reconciliation. Use two key spaces in `key` (string) so node events and container reorder events can coalesce cleanly:

`keyPath: 'key'`.

- Node key: `'node:' + bookmarkId`, fields `{ key, kind: 'node', bookmarkId, latestEventType, latestPayload, dirtyContent, dirtyParent, dirtyRemove, lastSeq, receivedAt }`.
- Container key: `'container:' + bookmarkContainerId`, fields `{ key, kind: 'container', bookmarkContainerId, dirtyReorder: true, lastChildIds?: string[], lastSeq, receivedAt }`.

Index: `bySeq` on `lastSeq`.

Events are coalesced per bookmark/container, then processed in `lastSeq` order in bounded batches. Store the latest event payload for content and the removal flag for deletion; for move/order state always re-read current bookmark state during reconciliation rather than replaying stale index numbers.

#### 5.10 `shadowConflicts`

`keyPath: 'conflictId'` (UUID).

Fields: `{ conflictId, type: 'content'|'move'|'delete'|'folder'|'session-folder', logicalId, bookmarkId, localSnapshot, externalSnapshot, baseSnapshot, createdAt, status: 'pending'|'resolved' }`.

Only unresolved user-relevant conflicts go here. Ordinary nonconflicting imports and exports do not create conflict rows.

#### 5.11 `opJournal` (persistent serial operation queue)

`keyPath: 'seq'` (positive integer assigned by the in-memory mutation pipeline).

Each row is one unapplied, durable operation record:

```text
seq: number                          monotonic sequence for total ordering
kind: 'write-set' | 'command'       write-set holds precomputed record values; command is for cold base reads
writes: Array<{ store: string, key: string | number, op: 'put' | 'delete', value?: Object }>
command?: Object                     domain command payload, used only for cold base-record commands
createdAt: number
```

No `applied` flag is needed. A journal row is deleted in the exact same IndexedDB transaction that applies its materialized writes. If that transaction commits, both the writes and the deletion commit. If it aborts, both roll back and the journal row remains for replay.

`meta` also stores `lastAllocatedSeq` and `lastMaterializedSeq`. Every journal write transaction updates `lastAllocatedSeq` to the highest `seq` included. Startup sequence allocation resumes above `max(meta.lastAllocatedSeq, meta.lastMaterializedSeq, highest pending opJournal.seq)`. Only the background `MutationPipeline` writes domain stores; UI pages, MRU, and bookmark shadow never write `nodes` or `liveLinks` directly.

---

## Part III — Order labels and persistent operations

### 6. Label algorithm and relabeling

Use safe positive integer labels and local relabeling. This is deliberately simple and deterministic; do not claim it is a strict formal O(1) worst-case order-maintenance algorithm. Its persistent operation cost is governed by IndexedDB index operations (expected O(log N) per record/index update).

Constants in `src/core/order-labels.js`:

```text
LABEL_GAP = 1048576                 2^20
MAX_LABEL = Number.MAX_SAFE_INTEGER
RELABEL_BLOCK = 64
```

Pure functions:

- `initialLabel(index)` → `LABEL_GAP * (index + 1)` for import label assignment (use a safe range and relabel if a container would exceed MAX_LABEL).
- `labelBetween(leftLabelOrNull, rightLabelOrNull)`:
  - `left = leftLabelOrNull ?? 0`.
  - `right = rightLabelOrNull ?? MAX_LABEL`.
  - If `right - left >= 2`, return `left + Math.floor((right - left) / 2)` (an integer strictly between them).
  - Otherwise return `null` to request relabeling.
- `labelAfterLast(lastLabelOrNull)` → `LABEL_GAP` when null, else `lastLabel + LABEL_GAP` if ≤ MAX_LABEL, else `null`.

For 20 repeated midpoint insertions at exactly the same position, a 2^20 interval provides roughly 20 halvings before exhaustion. Local relabeling of a 64-record block amortizes a bounded number of record rewrites per insert even under repeated same-point insertion.

#### Relabel segment planner

When `labelBetween` returns null, run `RelabelPlanner.plan(containerId, anchorPosition)` against the ordered records in that container:

1. Build an ordered candidate block of up to `RELABEL_BLOCK` records centered on the insertion point, including the new logical ID at its exact desired position (or the moved node at its new position).
2. Determine `lower = nearest non-block predecessor’s label ?? 0` and `upper = nearest non-block successor’s label ?? MAX_LABEL`. The boundaries are exclusive and are not relabeled.
3. Let `R` be block size and `space = upper - lower`. Compute `step = Math.floor(space / (R + 1))`. If `step >= 1`, assign `label_j = lower + j * step` for `j = 1..R`. These labels are unique and strictly between the boundaries.
4. If `step < 1`, expand the block by doubling the number of surrounding records fetched through `byContainerLabel` cursors (left and right alternately, retaining order), recompute boundaries, and retry. If the entire container is selected, relabel the whole container with fresh spacing derived from MAX_LABEL.
5. Perform updates in one IndexedDB readwrite transaction. Because `byContainerLabel` is unique, first write all selected records with temporary negative labels `-1, -2, …` (unique and outside the normal positive range), then write their final positive labels. Both phases are inside the same uncommitted transaction, so readers never observe them. The transaction locks serialize other writers.

`insertAfter` and `moveBefore` normally call `labelBetween` and only invoke the planner on integer exhaustion. For a new node, do not write a placeholder permanent label that could collide; include the new node in the transaction and write its chosen final label directly.

### 7. Core repository and domain invariants

Create `LogicalRepository` as the domain reducer and query interface over logical records, backed by `MutationPipeline` as the **only writer** of domain stores in IndexedDB. Background listeners, MRU, session services, and bookmark import reconciliation call repository methods; none writes `nodes` or `liveLinks` directly to IndexedDB.

For hot cached operations, `LogicalRepository` runs a synchronous reducer that updates the bounded in-memory working set and produces a precomputed write set and domain deltas. It emits those domain deltas immediately with `durabilityState: 'pending-journal'` and returns a `MutationReceipt` without awaiting IndexedDB. The persistent serial queue later commits the write set to `opJournal` (`durable` barrier) and materializes it into the domain tables (`materialized` barrier). On a journal failure, the pipeline rebuilds affected caches from committed IDB and emits corrective deltas; callers awaiting a destructive barrier must abort that destructive step.

Key invariants:

1. `logicalId` never changes. Moving or grouping updates `containerId` and `label` only.
2. Order relabeling never changes `revision` and never creates outbox entries.
3. Content changes (`title`, `url`), group metadata changes, and semantic position changes increment in-memory `revision` and place matching `nodes` and `exportOutbox` changes in the same journal write set, so they materialize atomically.
4. Live link changes update the in-memory live maps and place `liveLinks` changes in the journal write set, but do not change content `revision` for bookmark purposes (they can update a separate `liveStateVersion` if useful; do not reuse logical content revision for bookmark export).
5. Domain events emitted to the sidebar carry `logicalId`, the new `revision`, and `durabilityState` (`'pending-journal'` initially; consumers never infer persistence from UI receipt). Consumers ignore stale events with `event.revision < knownRevision` for that node (equality is idempotent). If a journal write fails, rollback/corrective deltas carry the restored revision and explicit error state.
6. No repository hot-path method scans an entire container to find an item by ID. Use primary key `get(logicalId)`. Neighbor lookup uses `byContainerLabel` with `IDBKeyRange` and a cursor.
7. Each native `nativeTabId` appears in at most one `liveLinks` row. Attaching a native tab already linked to logical A to logical B updates that row to B in one transaction and emits live-state deltas for both A and B so A’s live indicator is cleared.
8. A logical node’s `sessionId` always equals its owning container’s session. Moving across sessions updates moved nodes’ `sessionId` and counters (and for a moved group, updates descendant `sessionId` values in bounded batches). When a group moves as a container, only the group node’s `containerId` and bookmark position change; its children stay in that group container, so update their `sessionId` as an internal field update **without** `dirtyPosition` outbox entries or bookmark child moves. A group node must never be moved into its own `logicalId` or into one of its descendant group containers; reject that move before writing.
9. `setLastActiveLogical` verifies the target node exists and belongs to `sessionId` before writing.
10. `deleteNodes` defaults to `childrenBehavior: 'preserve-in-parent'`: deleting a group node preserves its child logical nodes by moving them to the deleted group’s parent container at the group’s position before removing the group node. It never silently deletes all children of a group. Actual descendant deletion is a separate explicitly named confirmed operation (`deleteGroupIncludingChildren`), not an accidental option default.

Required public methods (exact signatures for implementation):

```javascript
type MutationReceipt<T> = {
  seq: number,
  value: T,
  durable: Promise<void>,        // resolves after opJournal transaction commit
  materialized: Promise<void>    // resolves after domain/outbox writes + journal deletion commit
};

class LogicalRepository {
  async init(): Promise<void>     // replays pending opJournal rows before resolving ready
  createSession({ name }): MutationReceipt<SessionRecord>
  async listSessions(): Promise<Array<{ sessionId, name, lastActiveLogicalId, logicalTabCount }>>
  async getSession(sessionId): Promise<SessionRecord | null>
  updateSessionMeta(sessionId, patch): MutationReceipt<SessionRecord>
  async getNode(logicalId): Promise<NodeRecord | null> // memory cache first, else IDB after materialization barrier
  createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' }): MutationReceipt<NodeRecord>
  createGroup({ sessionId, containerId, name, color, anchorLogicalId = null, relation = 'after' }): MutationReceipt<NodeRecord>
  moveNodes(logicalIds, targetContainerId, position): MutationReceipt<void>
  // position = { anchorLogicalId, relation: 'before'|'after', exportAnchorLogicalId?, exportRelation? } or { endOfContainer: true }
  updateTabMetadata(logicalId, { url, title, favIconUrl = undefined }): MutationReceipt<NodeRecord | null>
  updateGroupMeta(logicalId, { name, color }): MutationReceipt<NodeRecord | null>
  attachLive(nativeTabSnapshot, logicalId): MutationReceipt<void>
  detachLive(nativeTabId, { expectedLogicalId = null } = {}): MutationReceipt<string | null>
  replaceLiveLinks(links): MutationReceipt<void>
  async getLiveLinksForWindow(windowId): Promise<LiveLink[]>
  async getLiveLinksForLogical(logicalId): Promise<LiveLink[]>
  async getLiveLogicalIdsForSession(sessionId): Promise<Set<string>>
  async getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}): Promise<Page>
  async getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()): Promise<NodeRecord | null>
  // direction 'next' or 'prev'; uses cache or byContainerLabel cursor range with exclusive bounds and skips excluded IDs
  async getFirstContainerItem(containerId): Promise<NodeRecord | null>
  setLastActiveLogical(sessionId, logicalId): MutationReceipt<void>
  deleteNodes(logicalIds, { childrenBehavior = 'preserve-in-parent' } = {}): MutationReceipt<Array<{ logicalId, bookmarkId }>>
  deleteGroupIncludingChildren(logicalGroupId): MutationReceipt<void> // explicit confirmed operation only
}
```

Cold operations whose base record is not in the bounded memory cache return `Promise<MutationReceipt<T>>`: the pipeline reads the base record after prior journal materialization barriers, then performs the same deterministic reducer step. All write-set journal entries contain final computed record values rather than commands to recompute placement at replay time. `position.exportAnchorLogicalId` and `position.exportRelation` record the semantic placement anchor for the bookmark shadow fast export path.

`getContainerPage` cursor semantics: `afterLabel` returns nodes with `label > afterLabel` in ascending label order; `beforeLabel` queries `label < beforeLabel` in reverse cursor direction and then returns that page in ascending label order. The runtime `GET_CONTAINER_PAGE` bridge resolves `anchorLogicalId` through one `getNode` read and converts it to these label bounds. Both labels null means start at the container’s first item for direction `'next'`.

`Page` shape:

```javascript
{
  containerId: string,
  items: Array<NodeRecord>,          // ordered by label, length <= limit
  hasMoreBefore: boolean,
  hasMoreAfter: boolean,
  childCount: number
}
```

Placement for `createTab`, `createGroup`, and `moveNodes`:

- `relation === 'after'` with `anchorLogicalId`: `prev` is the anchor node, `next` is the next node in target container after `prev.label`; compute label between `prev.label` and `next?.label ?? null`. This places the item immediately after the anchor logical node, before any saved-only items that follow it.
- `relation === 'before'` with `anchorLogicalId`: `next` is the anchor node, `prev` is the item immediately before `next` in the target container; compute label between `prev?.label ?? null` and `next.label`. This implements right-neighbor fallback while preserving saved-only items that precede the right anchor (for example `[S, X, A]` when S precedes right anchor A).
- `endOfContainer`: label after the current last label or relabel if full.
- For `moveNodes`, neighbor lookups must pass the moving `logicalIds` set to `excludeLogicalIds` so a node cannot be its own neighbor. Validate that `anchorLogicalId` is not in the moving set; if the user drags onto a selected item, resolve to the target container edge instead. If a single moved node already has its desired parent and position relative to its non-moving neighbors, return without writing. For multiple selected nodes, sort them by their current container and label (stable input order when from different containers), preserve that selected relative order, and insert them as one contiguous block at the requested anchor.

### 8. Native placement rules: left first, right fallback, group boundaries

The live placement resolver uses native live tabs and in-memory live mapping, not N logical records. M live tabs are small.

`LivePlacementResolver.resolve({ nativeTab, windowTabs, sessionId, targetContainerId })`:

1. Determine target logical container:
   - If native `tab.groupId !== -1`, use the group’s `logicalGroupId` via `nativeGroupLinks`. Unknown native groups are created/reconciled as logical group nodes before placement of their member tabs, with group metadata read from native `tabGroups` and without bookmark reload.
   - Otherwise target is the session root container `sessionId`.
2. Build an ordered list of candidate native live tabs in the window excluding `nativeTab.id` and internal MRU/bridge tabs. Use `liveByNativeTabId` (`Map<nativeTabId, logicalId>`) to map to logical IDs. Ignore candidates that are not currently attached or do not belong to the relevant native group/container context.
3. For ungrouped target (session root):
   - Find the nearest eligible left native live tab. If its logical node is a top-level tab in root, anchor on that node with `relation: 'after'`. If its logical node is inside a native/logical group, anchor on that group’s group node in root with `relation: 'after'` (the group folder boundary, not inside the group). If that group is represented by a group node, place after the group node.
   - If there is no eligible left anchor, find the nearest eligible right native live tab. If it is ungrouped, anchor on its logical node in root with `relation: 'before'`. If it belongs to a group, anchor on that group’s group node in root with `relation: 'before'` so the new ungrouped item is placed before the group boundary and any saved-only children stay inside their group.
4. For grouped target (a specific group container):
   - Only consider native tabs in the same native group (`nativeGroupId`) as eligible live neighbors. Use the same left-after/right-before rules, now directly on child logical nodes in the group container.
5. If no eligible anchor exists in the selected target container, use `{ endOfContainer: true }` (explicit fallback, documented and tested).
6. If the native tab is unmapped and already has a corresponding pending mount token, attach to that existing logical record instead of creating one.

Verify with these examples in tests:

- Giraffe/bird/dog/fish/cat from original prompt: logical `[giraffe, bird, dog, fish, cat]`, live `[giraffe, dog, cat]`; move `cat` after `giraffe` → `[giraffe, cat, bird, dog, fish]` for moved live positions while saved-only neighbors follow the anchor semantics. Test the exact specified expected order in the original prompt and separately test left-live-anchor placement where a saved-only item follows the anchor.
- Saved suffix preservation: group logical `[A(live), S(saved)]`, native group adds X after A → `[A, X, S]`.
- Right fallback with saved prefix: logical `[S(saved), A(live), B(saved)]`, native new X before A → `[S, X, A, B]`.
- Group boundary: ungrouped X created immediately after a live member of group G goes after G’s root group node, not inside G and not after later saved root items.

### 9. Live synchronization and persistence protocol

Background holds only small runtime maps:

```text
liveByNativeTabId: Map<nativeTabId, logicalId>
liveByLogicalId: Map<logicalId, Set<nativeTabId>>   // small live set, rebuilt from liveLinks on worker wake
nativeGroupLinks: Map<key, logicalGroupId>
LiveTabOwnership (existing reference-counted ownership)
pendingMountTokens: bounded queue of { logicalId, windowId, token }
per-key serial operation queues for import, move, and session switching
```

On worker wake within the same browser session:

1. Load `windowToSession` from `chrome.storage.local` and small liveLinks/nativeGroupLinks records from IndexedDB.
2. Validate current native tabs with `chrome.tabs.query` for windows of interest. Remove stale `liveLinks` whose native tab no longer exists, using strict transactions. For links with `unmountPending: true` whose native tab still exists, clear the flag and keep them attached; never treat an interrupted unmount as a reason to delete the logical record.
3. Do not load sessions’ N logical nodes. Rebuild only the small live maps.

On full browser restart:

- Native tab IDs may change. Load the persisted `liveLinks` table (about M records) and query native tabs (M records). Match these two small sets with duplicate-safe one-to-one matching using window/session binding, last known URL/title, native order, and group membership. Complexity is bounded by M (worst O(M²) over a tiny live set), not N.
- Native tabs matched to existing liveLinks attach to the existing `logicalId` and refresh their URL/title metadata.
- Unmatched native tabs create new logical records persisted to IndexedDB.
- Previously live logical records whose native tabs did not restore simply have no `liveLinks`; their logical records remain unmounted.

Rules for native events:

- `tabs.onCreated`:
  - Run existing per-tab import ownership protection (`tabImportQueue` semantics).
  - Re-read current native tab facts (`chrome.tabs.get`) before planning.
  - Match pending mount token by window and logical intent. If matched, attach to that logicalId through the synchronous repository reducer and enqueue its write set. Do not create a new logical record.
  - Otherwise resolve placement, create one logical node in the hot model, and attach its liveLink through the reducer. The journal write set contains the new node, live link, counters, and coalesced outbox record. No bookmark API is called by this listener.
- `tabs.onUpdated`:
  - Apply metadata to the hot model immediately and enqueue the node/outbox write set for URL changes. Title/favicon updates can be coalesced briefly but are flushed to the journal before unmount. `lastPersistedUrl/Title` markers in `liveLinks` advance only when the corresponding `nodes` values materialize. Never call bookmark API directly here.
  - Group changes use current native facts (`chrome.tabs.get`) and `LiveTabOwnership` so programmatic moves are not mistaken for external ungroup. Adapt the existing group-removal classifier to repository group containers. Do not reload bookmarks.
- `tabs.onMoved`:
  - Keep early `LiveTabOwnership` filtering and scoped operation serialization. Do not rely on a fixed 50 ms sleep as the only ordering guarantee; re-query current native order inside the operation.
  - Compute target container and anchor through `LivePlacementResolver`, call `repository.moveNodes([logicalId], targetContainerId, position)`. Do not rewrite unrelated records’ positions and do not touch bookmarks synchronously.
- `tabs.onActivated`:
  - Update MRU bounded visit tracking (logicalId) and `session.lastActiveLogicalId` (coalesced small write). Emit `active-changed` delta to sidebar. Do not reload or write bookmarks.

Unmounting (initiated by InfiniTabs) uses journal-first durability:

1. Re-read live native tabs to capture latest `url` and `title`. Enqueue one metadata-checkpoint write set containing the latest node content, outbox metadata flags, and `unmountPending: true` on `liveLinks`. Use a strict journal transaction (`durability: 'strict'`) and `await receipt.durable`. Do **not** wait for full `nodes` materialization.
2. Once the journal is durable, the operation is recoverable even if the worker dies before materialization. Call `chrome.tabs.remove` for the confirmed native IDs.
3. Only after native closure is observed or confirmed, enqueue removal of corresponding `liveLinks` and clear unmount state. Logical records remain. If journal write fails or native closure fails/tabs remain open, keep their live links, reconcile from current facts, and report failure rather than claiming unmount. On worker restart, pending journal rows replay before state is served and native tabs are reconciled with liveLinks.

Unexpected native tab close (`tabs.onRemoved` not owned by an explicit logical delete):

- Detach `nativeTabId` from `liveLinks` and update last-known metadata in a small transaction. Keep the logical record and its bookmark mapping. Emit live-state delta only.

Explicit `deleteNodes`:

- Persist MRU recovery information first (bounded recovery store keyed by logical identity or recovery ID).
- The reducer prepares one write set to remove `nodes` (and group containers/children according to explicit semantics), remove `liveLinks`, and write `operation: 'delete'` outbox records with base tombstone data. Enqueue it and `await receipt.durable` before closing any native attachments or treating deletion as durable. Emit immediate memory deltas with pending status and corrective deltas only if journal commit fails.
- Bookmark removal happens later in the bookmark shadow flush after the journal write materializes into `exportOutbox`.

Mounting (`focusOrMountLogicalTab` replacement):

- Check `liveLinks` by `logicalId`; if an attachment exists and its native tab is still present, focus it (`chrome.tabs.update(active: true)`) and return. No bookmark read is needed.
- Otherwise read the single logical node by primary key, create a native tab with its URL/title context, and attach through a pending mount token so `onCreated` does not create a duplicate logical record. Persist the live link. If native creation fails, leave the logical node unchanged and reject cleanly.

### 10. Bookmarks as shadow: exact mirror, export, and reconciliation design

#### 10.1 Layout and default settings

When enabled (default), every session has one subfolder under the InfiniTabs root bookmark folder. Root folder title remains `InfiniTabs Sessions` for continuity and migration. Group nodes map to group folders; tab nodes map to tab bookmarks. Session folder titles use the existing session title formatter for display compatibility, but identity always comes from `sessions.sessionId` and `shadowContainers`, never from parsing a bookmark title on hot paths. Group shadow folder titles use `formatGroupTitle` and tab/group fields in IndexedDB remain clean structured fields.

Settings in `chrome.storage.local` under key `bookmarkShadow` with defaults:

```javascript
{
  enabled: true,                       // global on/off; mirrors every session when true
  quietDelayMs: 120000,                // 2 minutes without new dirty export entries
  maxDelayMs: 600000,                  // force a batch within 10 minutes even with continuous edits
  batchSize: 100,                      // max bookmark write calls per yielding slice
  externalContentImport: 'unmounted-only',
  externalOrderImport: 'nonconflicting',
  externalDeletePolicy: 'confirm',
  externalLiveChangePolicy: 'never-auto-navigate',
  importManualBookmarksInManagedFolders: true
}
```

Do not add an `idle` permission just for export. Use quiet debounce, max-delay fallback, session switch/checkpoint triggers, and an explicit “Sync bookmarks now” button. Never rely on `runtime.onSuspend` to complete a large bookmark export. Always read settings by merging stored partial objects field-by-field over these defaults; never replace the whole defaults object with a stored partial object after an upgrade.

When `enabled` is false:

- `BookmarkShadowCoordinator.stop()` clears timers, unsubscribes or makes all bookmark event handlers no-ops, and performs zero bookmark API calls.
- IndexedDB and live tab operations continue unchanged, including outbox coalescing in IndexedDB.
- `logicalRepository` and sidebar never read bookmark state.
- The existing bookmarks remain on disk untouched.

When `enabled` becomes true after being false:

- Do not import bookmarks over newer IndexedDB data.
- Run reconciliation using accumulated coalesced outbox flags, existing `shadowLinks` base fields, and current IndexedDB state. Missing shadow bookmarks for existing logical nodes are created; nodes deleted while disabled have tombstone outbox records if previously mapped. If outbox state was intentionally cleared through a “Forget shadow” action, perform a full targeted reconciliation per session by container diff, never delete-and-recreate entire folders blindly.

#### 10.2 Coalesced export algorithm

`BookmarkShadowCoordinator` owns one serial queue. Before reading `exportOutbox`, it awaits `mutationPipeline.materializePending()` (a materialization barrier only for the exporter, never for live operations) so it never exports outbox state from an operation whose journal write later fails. It then reads outbox rows with `seq <= startMaxSeq` using `bySeq`. New outbox writes during export receive larger `seq` values and are not deleted by this batch.

### Common path: fast semantic-anchor export (no whole-container merge)

For an affected container with **no external order conflict flag** from `bookmarkInbox`/`shadowConflicts` and no unhandled external manual-add flag:

1. Resolve the session/group shadow folder mappings (`shadowContainers`), creating only missing parent folders before children. Group all outbox `upsert` and `delete` rows for that container by logicalId; outbox is already coalesced to one row per logicalId.
2. Order `upsert` rows by current in-memory/IDB logical order (the queue reads through repository materialized state). Process `delete` rows separately with tombstone checks.
3. For each dirty item, process only that item rather than walking the container:
   - Content: if `dirtyContent`, read the materialized node by `logicalId` and call `bookmarks.update(existingBookmarkId, { title, url })` only when the bookmark’s current fields differ (use cached event/current values or a targeted node read). This updates the same bookmark in place.
   - Position: if `dirtyPosition` or `bookmarkId` is null, use the recorded semantic intent `positionRelation` (`after`/`before`) and `anchorLogicalId`. Translate the anchor logical node through `shadowLinks` to its `anchorBookmarkId`. Read `anchorNode = await bookmarks.get(anchorBookmarkId)` to obtain its **current** numeric index and parent; compute destination `parentId` and `index` relative to that anchor. Call `bookmarks.create` for new items or `bookmarks.move` for existing items. Respect pre-removal index adjustment for same-parent moves. If several new items form a chain, use the previously created bookmark node as the next item’s anchor to avoid redundant `get` calls.
   - If `anchorBookmarkId` no longer exists or its parent conflicts with the target container, fall back to resolving current repository neighbors or use the full conflict merge path below. Never use a stale index stored at enqueue time.
   - Group deletion with preserved children still obeys the deletion safety rule: move every surviving child bookmark out of the folder first, verify its `parentId`, and only then remove an empty group folder. Never call `bookmarks.remove` on a non-empty folder unless explicit descendant deletion was confirmed.
4. Persist newly created bookmark IDs immediately to `shadowLinks`. In each completed slice, conditionally delete outbox rows only when their current `seq` equals the processed `seq`, and update `baseTitle`, `baseUrl`, `baseParentBookmarkId`, and `lastExportedRevision` for the revisions actually written.
5. At the end of a clean export pass, refresh `baseOrderHash` once per touched container from current bookmark child IDs. That single O(k) browser read per touched container at pass end is allowed; it avoids whole-container IDB scans, fresh label writes for every item, and LIS computation. External reorder detection remains exact.

### Conflict-only path: whole-container order merge and LIS diff

Use this path only when external order changes overlap local position dirty flags in the same container, when semantic anchor resolution repeatedly fails because of structural divergence, or on an explicit full consistency check:

1. Read current bookmark children of only the affected container via `chrome.bookmarks.getChildren(bookmarkContainerId)`, never `getSubTree`.
2. Import or retain external unlinked bookmarks according to the manual-add policy.
3. Build `localPositionDirtyIds` and `mergedIds`. Starting from current bookmark logical order, place each local dirty item in its current logical relative order after its nearest preceding logical item present in the merged list, or before its nearest following item, or append. Use a temporary `Map<logicalId, ListNode>` doubly linked list for O(1) insertion/removal; total merge is O(k + K).
4. Persist merged order labels to IndexedDB in bounded transactions without changing domain revision or adding new outbox entries, so IndexedDB converges to the merged order while local dirty positions are preserved. Handle group child moves before any group folder deletion.
5. Compute content operations (`update` in place only when values differ; delete only per tombstone/conflict policy).
6. Compute LIS of current bookmark IDs by their index in desired `mergedIds` and move only non-LIS items using a mutable `workingIds` list/index map and pre-removal index semantics. New items are created at desired positions and mapped immediately to `shadowLinks`.
7. Apply the same creation-recovery, conditional outbox deletion, base update, and `baseOrderHash` refresh rules as the common path.

### Creation recovery, yielding, and failure handling (both paths)

- Creation recovery: because Chrome assigns bookmark IDs on create, persist each returned bookmark ID immediately. If the worker dies after create executed but before mapping commit, recovery looks for an unclaimed bookmark in the intended parent matching pending URL/title and recent context; if unique, claim it rather than duplicating. Never delete unclaimed bookmarks by guesswork.
- Yield after each `batchSize` bookmark write calls with `setTimeout(resolve, 0)` and run the conditional outbox/base transaction per completed slice so progress survives worker suspension.
- On failed bookmark calls, retain uncompleted outbox entries, record error status, and retry with exponential backoff (start 30 s, cap 30 min with jitter). Never roll back materialized logical state or wipe folders.
11. On any failed bookmark call, retain uncompleted outbox entries, record last error status, and schedule exponential backoff retry (start 30 seconds, cap 30 minutes with small jitter). Do not roll back IndexedDB logical state and do not loop tightly.

Outbox `seq` conditional deletion plus base updates are crucial. Never clear outbox wholesale after an asynchronous loop.

#### 10.3 Bookmark inbox and three-way merge

The Chrome Bookmarks API observes changes to Chromium’s bookmark model, not the bookmark file on disk. Edits made by other extensions, Chrome’s bookmark manager, or Chrome Sync (through the bookmark model) generate bookmark events. A direct edit of the bookmark file by external software on disk is not observed until Chrome loads or imports it. `onImportBegan` and `onImportEnded` (exact names; not `onImportBegin`) bracket import sessions, and `onChanged` only covers title and URL changes.

Register bookmark listeners once at startup if API exists; handlers immediately return when `bookmarkShadow.enabled` is false. Events write/coalesce into `bookmarkInbox` in IndexedDB and schedule processing after a short quiet window (default 2 seconds, configurable internally). Use `onImportBegan` and `onImportEnded` to defer external bulk-import processing until import ends plus quiet settling; do not drop other event semantics permanently.

Reconciliation processes inbox batches through the same coordinator as outbox so local export and external import never run concurrently:

For each affected bookmark (current state read from bookmark API or event removal snapshot):

- Locate `shadowLinks` by `bookmarkId`.

**Case 1: no shadow link and bookmark is new**

- If inside a managed session/group container and `importManualBookmarksInManagedFolders` is true and event is not a pending local creation: import as a new logical node with a new UUID, label derived from current bookmark neighbors’ logical labels, and create `shadowLinks` with base equal to current bookmark state. Outbox must not contain an `upsert` for this import.
- Otherwise ignore for state changes. It remains an external bookmark and local exporter must not delete it.

**Case 2: linked bookmark content (`onChanged`)**

Compare `base` (`baseTitle/baseUrl`), current IDB node fields, and current bookmark fields:

- Only bookmark differs from base: if logical node is unmounted (`getLiveLinksForLogical` is empty), import URL/title into IndexedDB with an import-origin repository method that updates node fields and revision without creating an export outbox entry, then update shadow base. If logical node is live, do not auto-navigate; record a pending/conflict entry according to `externalLiveChangePolicy` (`never-auto-navigate`) and let the next local live metadata update or explicit user action decide.
- Only IDB differs from base: leave IDB and let outbox export update bookmark in place.
- Both differ from base:
  - If values are equal to each other, just update base.
  - If values differ, default active-IDB-wins for content (`bookmarks.update` later through outbox), while saving the external value in `shadowConflicts` with status resolved-by-policy or pending for visibility. Never lose the external value silently.

**Case 3: move to another parent (`onMoved` with `oldParentId !== parentId`)**

- If `parentId` or `oldParentId` is outside managed InfiniTabs shadow containers and the bookmark is linked, treat according to move policy. For default conservative behavior, a move into another session is a cross-session logical move only if the user enables cross-container external moves; otherwise record a conflict and do not duplicate the logical tab. A move outside InfiniTabs shadow root is external detachment: default keep logical record and detach shadow link, never follow by deleting the bookmark.
- If moving between two InfiniTabs session/group folders and there is no local outbox `dirtyPosition` for that logical node: update the logical node’s `containerId` to the corresponding logical container and compute a new label from neighboring logical items using repository move logic with import-origin (no outbox). If there is a pending local position change for the same item, keep the local item’s outbox intent and record external position for conflict log; local dirty position wins during export.

**Case 4: same-container reorder (`onMoved` same parent or `onChildrenReordered`)**

- Compute current bookmark child-ID order and its hash. If it equals `shadowContainers.baseOrderHash`, this was already reconciled/self-induced state; ignore.
- If different, external reorder happened (or an earlier partial export failed). If no pending local position outbox for items in the container, import the bookmark order into IndexedDB labels in bounded transactions without deleting records and update `baseOrderHash`. If local position changes are also pending in the same container, use the order merge in Section 10.2 (which preserves local dirty positions and external order for clean items) and log a resolved order merge.

**Case 5: bookmark removed (`onRemoved`)**

- Remove or mark the shadow link broken. Follow `externalDeletePolicy`:
  - `'confirm'` (default): do not delete the logical record. Write a pending `shadowConflicts` entry of type `delete`. Also do not immediately recreate the bookmark. The mirror is marked temporarily incomplete for that item until the user chooses “Keep and restore bookmark” (creates a new bookmark at the logical position on next flush) or “Delete logical tab” (explicit confirmed logical deletion). This satisfies “require confirmation for deletions” and avoids unexpected reappearance or data loss.
  - If the user explicitly chose a non-confirm policy in settings later, apply only that documented policy; tests pin `'confirm'` as default.
- Removing a whole session bookmark folder externally: detect that `shadowContainers.bookmarkContainerId` is in `removeInfo` or `removeInfo.node` subtree. Mark `shadowContainers.status = 'missing-folder'`, create one conflict record for the session, keep IndexedDB untouched, and require user confirmation before recreating the folder or replacing IDB from backup.

### 11. Recovery from bookmarks, migration, and disable behavior

#### 11.1 When IndexedDB exists (normal operation)

Never use `loadSessionFromBookmarks` as the background state source. IndexedDB `sessions`, `nodes`, `liveLinks`, and `meta` provide session lists, current session metadata, last active logical ID, and bindings. `windowToSession` maps to UUID `sessionId`.

Explicit “Restore from bookmarks” is available even when shadow is disabled:

- It is a one-time explicit read and is allowed to use `chrome.bookmarks.getSubTree` for the chosen session folder only.
- Before replacing an existing IDB session with different content, require confirmation. Offer default-checked option “First export current IndexedDB session to a separate recovery session folder in bookmarks,” which exports to a new backup session without overwriting the snapshot being restored.
- Replace only the chosen session’s IndexedDB nodes, links, and labels in an import transaction set, preserving the chosen bookmark mappings and initializing `baseTitle/baseUrl/baseParentBookmarkId` and outbox empty for imported nodes.

#### 11.2 When IndexedDB is missing (for example uninstall/reinstall)

On startup, if `meta.coreMigration.state !== 'complete'` and `sessions` is empty:

1. Search for `InfiniTabs Sessions` root folder by title (same discovery rule as `ensureRootFolder`, handling old `LazyTabs Sessions` migration only if still appropriate and verified). If multiple root folders exist, choose exact titled root and surface a nonblocking choice for ambiguous duplicates rather than merging them silently.
2. If root and session folders exist, run `importSessionsFromBookmarks({ mode: 'initial-recovery' })` for all session subfolders. Otherwise create empty sessions as needed from native windows.
3. Import assigns new UUID `sessionId`s and new UUID `logicalId`s, builds group nodes from group subfolders, assigns labels `initialLabel(i)` in bookmark order, populates `shadowLinks` and `shadowContainers` from existing bookmark IDs, and initializes base fields. Outbox starts empty.
4. Convert `windowToSession` and workspace session references through a migration map from legacy bookmark folder ID to new UUID `sessionId`.
5. Attach already-live native tabs to the imported logical records rather than creating duplicate logical tabs. During this one-time O(N) import only, build an operation-local `URL -> imported logical nodes` list per session (and respect native group container context and native order). For each native live tab, choose one unclaimed logical candidate from that session’s candidate list (preferring matching group and native order); attach it to that existing `logicalId` and write `liveLinks`. Only native live tabs with no remaining unclaimed candidate create a new logical node. Discard the URL candidate map immediately after startup reconciliation. Do not use per-live-tab `.find()` over N nodes.
6. Mark migration complete only after all conversions and live links commit.

This import path is the only normal full bookmark tree read. It runs once on an empty new IndexedDB or on explicit user restore, never on ordinary tab events or ordinary worker wakes.

#### 11.3 Migration of existing installations (IDB present but schema new)

One-time migration from legacy bookmark-backed InfiniTabs to IDB:

- Read each existing session bookmark subtree once and create UUID `sessions` and `nodes`. Preserve bookmark folder IDs in `shadowContainers` and `bookmarkId` in `shadowLinks` with current values as base. Assign labels in existing order. Group titles/colors are parsed with existing `parseGroupTitle` into clean `name`/`color` fields.
- Migration is per session and resumable. Store `coreMigration.sessionsDone` with session bookmark folder IDs. If interrupted mid-session, delete only that incomplete session’s partially written nodes/links using the `bySessionId` index on `nodes` and `liveLinks` and re-import that session from its unchanged bookmark folder. Never delete the bookmark folder.
- Build `legacyBookmarkFolderId -> new sessionId` and `legacyBookmarkId -> new logicalId` maps in temporary IndexedDB stores or memory. Convert:
  - `windowToSession` values from bookmark folder IDs to new `sessionId` UUIDs.
  - `workspaceHistory`, `favoriteWorkspaces`, and `lastKnownWorkspace` `sessions[].sessionId` values. Workspace snapshots store session IDs, not full logical arrays; after conversion they remain valid.
  - MRU recency keys from `bookmarkId` to `logicalId` using `shadowLinks` (see Task 15). Convert recovery records’ bookmark references to logical IDs or mark them for fresh logical-record restoration.
- Migrate live native tabs to `liveLinks` using current native IDs and the new logical IDs. Keep existing operation ownership and duplicate-URL-safe one-to-one matching; use operation-local maps and do not match each live tab with a linear scan of N nodes. An operation-local URL→candidate logical IDs map built once during migration is allowed and discarded afterward.
- Keep `chrome.storage.local` legacy values backed up under a non-executed migration-backup key only if small, or in IDB `meta` backup records. Do not retain dual authoritative runtime state. After verification of migration completion, stop using legacy bookmark-backed state for hot paths.

#### 11.4 Bookmark shadow disable and re-enable semantics

Disabling shadow in Options sets `bookmarkShadow.enabled = false` and persists to `chrome.storage.local`. It immediately cancels timers and calls `BookmarkShadowCoordinator.setEnabled(false)`. Bookmark listeners remain registered at most once (or are removed) but do nothing while disabled.

While disabled, users see a clear status in Options: “Smart Bookmark Shadow is off. IndexedDB is the only active store; bookmark snapshots will become stale and external bookmark edits are not imported.”

Re-enabling sets `enabled = true`, reconciles pending coalesced outbox and current `shadowLinks` base, and resumes normal mirrored behavior. It never imports bookmarks over IndexedDB automatically. Explicit restore remains a separate confirmed action.

---

## Part IV — Consumers, sidebar, MRU, workspaces, and performance

### 12. Sidebar protocol and bounded rendering

The sidebar must not receive a full N-item session after each operation. Background repository emits immediate in-memory domain events after the synchronous reducer commits its cache changes (tagged `durabilityState: 'pending-journal'`, followed by corrective deltas if journal persistence ever fails); `SessionEventBridge` maps them to messages for the window(s) bound to that `sessionId`. Sidebar interaction therefore never waits for materialized `nodes` writes.

Runtime messages:

```text
GET_SESSION_META { windowId }
  -> { sessionId, name, lastActiveLogicalId, logicalTabCount, rootItemCount, activeNativeTabId }

GET_CONTAINER_PAGE {
  sessionId, containerId,
  anchorLogicalId = null,           // optional item to center around
  afterLabel = null, beforeLabel = null,
  direction = 'next', limit = 100
} -> Page

GET_LOGICAL_ITEMS { logicalIds: string[] }   // bounded to visible/current set, max 500 per call
  -> { items: NodeRecord[] }

GET_SESSIONS_LIST {}
  -> session summaries (id, name, count, lastActiveLogicalId), not N tab arrays

Runtime events from background:
LOGICAL_NODES_CHANGED {
  windowId,
  sessionId,
  upserts: NodeRecord[],            // only changed nodes and only for this session
  moved: [{ logicalId, containerId, anchorLogicalId, relation, revision }],
  deleted: [{ logicalId, revision }],
  liveChanges: [{ logicalId, liveTabIds, windowId, revision }],
  activeLogicalId?: string,
  sessionMeta?: { name, lastActiveLogicalId, logicalTabCount }
}
```

Sidebar design:

- Maintain `rowsByLogicalId` and `groupContainers` only for loaded pages and visible windows. Do not maintain `currentSession.logicalTabs` for N items.
- Use fixed-height virtual rows or windowed paging with overscan. The final state must keep DOM node count bounded by visible rows plus overscan, independent of N. A simple final approach is a fixed row height from CSS and absolute-positioned row containers inside a scroll viewport, with loaded page buffers around the visible range. Exact offset calculations can use page cache positions and container `childCount`/`logicalTabCount` estimates; when landing in a new region, query pages around an anchor label rather than scanning to a numeric rank.
- Use bidirectional cursor loading (`afterLabel`/`beforeLabel`) to append or prepend pages as the user scrolls. Do not implement random access by scanning from the beginning of a container.
- Delta insertion into visible DOM uses anchor row references (`insertBefore`), not numeric position arrays. If the affected node or its anchor is outside the currently loaded window, update counts/mark container stale and do not fetch N items. The next page load reads current order from IndexedDB.
- Active highlight and live indicator update only affected row elements. Search highlight updates only classes of visible matching rows unless search explicitly navigates to a match, in which case load the page containing that match.
- Search runs through background paged search messages with cancellation tokens and debounce (200 ms). It scans logical nodes in container label order in bounded pages, yields between pages, and returns up to a page of matches plus a continuation cursor. It never builds a maintained inverted index. “Live only” filtering uses the small `liveLinks` table, not a scan of N saved nodes.
- Sidebar drag and drop sends logical IDs and target logical container/anchor IDs to background. Background uses repository moves and native operations if live. No local reordering of a giant JS array.

Compatibility during migration milestones may temporarily retain a full-state adapter behind a non-default development flag, but final merged default code removes hot-path `STATE_UPDATED` full-session notifications and `haveTabsChanged` full-array comparison.

### 13. Workspaces, sessions, options, and MRU integration

#### Sessions and workspaces

- `createSession` creates a UUID `sessions` record and `logicalTabCount = 0`. Shadow folder creation happens asynchronously through outbox/export when shadow is enabled; session creation itself does not await bookmark folder creation. A shadow status field can show “folder pending.”
- `bindWindowToSession(windowId, sessionId)` sets `windowToSession` and updates session binding metadata. It loads at most session metadata and live links for that window, never `loadSessionFromBookmarks`.
- `saveTabsBeforeUnloading` replacement:
  - Await per-tab import ownership for unmapped live tabs so each already has a logical node.
  - Enqueue one metadata-checkpoint write set through `MutationPipeline` and await its strict journal commit (`receipt.durable`). Do not wait for full materialization or on `bookmarks.update` / `BookmarkUpdate.flush()`.
  - Then close native tabs. Because the journal is durable and startup replays it before serving state, crash recovery restores exact logical metadata even if materialization had not run. Bookmark shadow export can run later.
- `isWorkspaceTrivial` uses `session.logicalTabCount` and fetches at most one node to inspect URL, never `session.logicalTabs`.
- Workspace snapshots keep `{ sessionId (UUID), windowId (reference only) }` plus geometry and name. `restoreWorkspace` validates sessions via `repository.getSession`, creates/rebinds windows, mounts the target last active logical node, and never calls `chrome.bookmarks.get(sessionId)` to prove a session exists.
- Session rename updates `session.name` and enqueues a shadow group-folder title update (no live reload). Session delete uses explicit confirmed logical deletion and shadow tombstones.

#### Options and permissions

Add `"unlimitedStorage"` to `src/manifest.json` permissions. Keep `"bookmarks"` because shadow is enabled by default. Do not add `idle`, nativeMessaging, or other unnecessary permissions.

In `options.html` and `options.js`, add a “Smart Bookmark Shadow” section:

- Checkbox `bookmarkShadowEnabled` default true.
- Quiet delay input (minutes, default 2, clamp 0.25–60) and max delay (default 10, clamp >= quiet).
- External import policy display/current defaults (read-only or editable only if implemented with exact policy mapping).
- Status fields: enabled state, pending outbox count, unresolved conflict count, last successful export time, last error.
- Buttons:
  - “Sync bookmarks now” (calls background runtime message `FLUSH_BOOKMARK_SHADOW`, resolves when a full clean pass or current batch completes).
  - “Restore from bookmarks…” (opens a selector of bookmark session folders, warns about unexported IndexedDB changes, requires confirmation).
  - “Resolve bookmark conflicts…” if `shadowConflicts` count > 0 (simple list with Keep IndexedDB / Keep bookmark / Delete logical confirmation actions).

All settings UI uses `chrome.runtime.sendMessage` to background for shadow state and flushes, never imports modules that touch background state directly.

#### MRU migration and operation without bookmarks

MRU must work when Smart Bookmark Shadow is disabled and must not read the whole bookmark tree. Update `src/mru/service.js`, `store.js`, and `chrome-adapter.js`:

- `MruService` catalog keys and `observeView`/`matchCandidate`/`query` item identity become `logicalId`. Item `key` sent to popup can be `'tab:' + logicalId` (keep prefix convention to minimize UI churn), and deleted recovery items use a separate key prefix as before. `currentBookmarkId` fields in context can be renamed to `currentLogicalId` with a compatibility alias only during migration.
- `RecencyStore` records `{ logicalId, lastViewedAt, sequence }` and storage keys `visit:${logicalId}`. Add a one-time migration from `visit:<bookmarkId>` records using `shadowLinks` to find `logicalId`. Do not retain both keys after migration.
- `RecoveryStore` records store `logicalId` for surviving logical references and `restoredLogicalId` for restored items. Restoring a deleted logical tab creates a new logical record via `repository.createTab` (new UUID) and records `restoredLogicalId`, rather than calling `chrome.bookmarks.create` directly.
- `MruChromeAdapter` constructor dependencies replace `refreshSession`, bookmark `getRoot`, and bookmark existence checks with repository methods: `getNode(logicalId)`, `listSessions()`, `getLiveLinksForLogical(logicalId)`, and `focusOrMountLogicalTab(windowId, logicalId)`.
- `refreshCatalog` becomes `refreshWorkingSetCatalog`: collect only `logicalId`s referenced by bounded `recencyStore` visits plus currently active/live session items needed for current display, fetch them via bounded `repository.getNode` calls (or a repository `getNodesByIds` with max batch size), and build `service.catalog` for those items. Do not call `bookmarks.getSubTree` and do not load all N logical items. For searches within existing MRU semantics (visits + recovery list), this is sufficient and preserves current behavior. Live-only flags come from `liveLinks`.
- Bookmark `onRemoved` in MRU must not assume logical deletion: Smart Bookmark Shadow handles shadow links. MRU only captures deletion recovery snapshots when an explicit logical deletion occurs (or if the user explicitly chooses “Delete logical tab” from a bookmark conflict). Do not purge recency visits when only a shadow bookmark is deleted.
- Explicit logical deletion calls MRU recovery capture before `repository.deleteNodes`. MRU bookmark event listeners are only for shadow catalog metadata if needed; preferred: MRU listens to repository domain events instead and removes its direct bookmark listeners entirely.

---

## Part V — Complexity and failure guarantees

### 14. Complexity summary (N logical items, M live, S visible page size, K dirty items, P outbox rows)

| Operation | IndexedDB/repository | Sidebar/background memory | Bookmark cost with shadow enabled |
|---|---:|---:|---:|
| Focus live logical tab | O(1) map lookup + native activate | O(M) live maps | None |
| Mount unmounted logical tab | O(log N) one node read or cache hit + native create | Bounded | None on mount itself; no bookmark write needed |
| Unmount live tab | O(1) hot-map updates; await strict `opJournal` commit (page work O(log J), J = pending journal rows) + native close | Bounded | Materialized outbox updates later; never waited on for unmount |
| Native `tabs.onCreated` | O(M) live placement + O(log N) node write | Bounded | Later one create at next export |
| Native `tabs.onMoved` | O(M) live placement + O(log N) moved-node update | Bounded | Later moves only net moved items |
| Metadata update | O(log N) record write | Bounded | Later coalesced `update` in place |
| Move group container | O(log N) group node update | Bounded | Later one folder `move`, children untouched |
| Relabel order maintenance | Occasional local block relabel; no semantic export dirtying | Block size bounded | Zero bookmark operations |
| Worker wake within browser session | O(M + G_live) live-link reads | O(M) | None |
| Full browser restart live reconciliation | Bounded by M native/live-association sets | O(M) | None |
| Sidebar page fetch | O(log N + S) | O(S) loaded items | None |
| Shadow export fast path | O(D) distinct dirty items plus their anchor lookups; no whole-container label rewrite or LIS | Outbox O(dirty items), no N mirror | Targeted creates/updates/moves only; browser API internal cost per call still applies |
| Shadow conflict order merge | O(k + K) merge + O(k log k) LIS per conflicted container only | Bounded temporary working structure | Used only on overlapping external/local order conflicts or explicit consistency checks |
| Restore from bookmarks | O(N_session) once | Per import batch | Reads chosen bookmark session subtree |

### Explicit in-memory O(1) versus persistent O(log N) (and journal page work)

The complexity guarantees in this design apply at different layers and must never be conflated in reviews or benchmarks:

| Layer | Data structure | Lookup / move / enqueue cost | What the cost depends on |
|---|---|---|---|
| In-memory live maps | `Map<nativeTabId, logicalId>`, `Map<logicalId, Set<nativeTabId>>` | O(1) expected lookup/update | M (live tabs) for memory size, not lookup depth |
| Bounded hot-order cache | D labels on nodes plus bounded `prevInCache`/`nextInCache` links and `Map<logicalId, CacheNode>` | O(1) expected label/link updates after anchor lookup; local relabel block bounded | Bounded cache size S, not N |
| Enqueue to mutation pipeline | Ring buffer with head index (never `Array.shift()`) | O(1) amortized per queued operation | Number of queued items for memory only |
| Durable journal write | IndexedDB `opJournal` keyed by `seq` | Expected O(log J) B-tree page work per small row; J = pending journal rows, normally small | Group commit amortizes transaction/fsync/IPC overhead across K rows, so fixed overhead per operation is O(1/K) |
| Materialized domain write | IndexedDB `nodes`/`exportOutbox` B-tree indexes | Expected O(log N) page work per distinct record after write-set folding | Performed sequentially by background materializer, not on live interactive hot path |

A strict unmount commits its metadata checkpoint to the small `opJournal` tree and does not have to wait for materialized `nodes` writes. Full materialization still occurs promptly in the background and is atomic with journal-row deletion.

A caveat remains and must be documented in tests/reports: no pure WebExtension can prevent Chromium from serializing its bookmark file during bookmark shadow exports. The redesign removes that serialization from hot-path latency and reduces its frequency. It does not eliminate the browser-level cost when the user explicitly chooses frequent shadow exports. At extreme bookmark counts, users can disable shadow.

### 15. Required failure semantics

- **Before unmounting native tabs:** the metadata-checkpoint write set is durably committed in `opJournal` (strict transaction). Full materialization is not required first because startup replays `opJournal` before serving state. If journal write fails, native tabs are not closed; failure is reported and cache reconciled from committed state.
- **If worker is killed after journal commit before materialization:** `opJournal` rows remain. Startup replays them in sequence order and materializes state + deletes journal rows atomically.
- **If worker is killed during a materialization transaction:** IndexedDB aborts the whole transaction, so domain/outbox writes and journal deletions roll back together. All batch rows remain for deterministic replay.
- **If worker is killed during bookmark export:** IndexedDB logical state is already committed. Outbox entries remain except conditionally cleared per acknowledged item. Next export resumes without full-folder wipe.
- **If external bookmark changed since base:** do not overwrite unrelated or conflicting external state silently. Apply exact three-way rules and conflict records.
- **If a bookmark is deleted externally:** default policy records a conflict and keeps logical tab. It neither deletes logical data nor silently recreates the bookmark before user choice.
- **If shadow is disabled:** zero bookmark API calls, zero automatic bookmark-driven changes to IDB, full logical/live functionality in IndexedDB.
- **If IDB itself is lost but bookmarks remain:** explicit or initial recovery imports the last bookmark snapshot. It is understood that changes after the last export are present only in lost IDB; users are warned that shadow export interval determines bookmark freshness.

---

## Part VI — File map and implementation tasks

### 16. File structure and responsibilities

Create focused modules. Do not add all logic back into `background.js`.

| Path | Responsibility |
|---|---|
| `src/core/indexeddb-driver.js` | Small promise/transaction wrapper: `openDatabase`, `requestToPromise`, `transactionDone`, strict durability helper, key-range helpers, and store-level batch helpers. No domain rules. |
| `src/core/order-labels.js` | Pure label constants, `labelBetween`, `labelAfterLast`, `initialLabel`, and pure `computeRelabelAssignments` functions. |
| `src/core/logical-store.js` | Schema version, object store/index creation (including `opJournal`), low-level transactions over `nodes`, `sessions`, `liveLinks`, `nativeGroupLinks`, `shadowLinks`, `shadowContainers`, `exportOutbox`, `bookmarkInbox`, `shadowConflicts`, `opJournal`, and `meta`. Accepts `{ databaseName, idbFactory }`. |
| `src/core/mutation-pipeline.js` | Persistent serial queue with WAL: ring buffer, synchronous reducer integration, sequence allocation, journal group commit, write-set folding, two-phase label materialization, conditional journal-row deletion, startup replay, `durable`/`materialized` barriers, and failure recovery. |
| `src/core/logical-repository.js` | Synchronous domain reducer and query methods in Section 7, bounded hot-order cache, label relabel integration, counters, write-set generation (nodes/liveLinks/exportOutbox together), and domain event emitter. Never writes domain stores outside `MutationPipeline`. |
| `src/core/live-placement.js` | Pure/Chrome-boundary placement resolver using native live tabs and live maps (left/right/group rules). |
| `src/core/live-tab-sync.js` | Native tabs/groups/windows listeners, live map ownership, operation queues, strict unmount/mount, group feedback suppression. |
| `src/core/bookmark-gateway.js` | Narrow wrapper for bookmark create/update/move/remove/getChildren/get/getSubTree for shadow and restore. Encapsulates Chrome index semantics and makes unit testing easy. |
| `src/core/bookmark-shadow.js` | Outbox flush planner, coalesced order merge, LIS diff, base updates, inbox three-way reconciliation, settings state, timers, enable/disable lifecycle, health status. |
| `src/core/session-service.js` | Session CRUD/switch/rename/list, window bindings, save-before-unload, session defaults, last active selection. |
| `src/core/bookmark-importer.js` | Initial recovery from bookmarks when IDB is missing, explicit restore, and legacy migration import (no hot-path use). |
| `src/core/legacy-migration.js` | Conversion of `windowToSession`, workspace snapshots, and MRU bookmark references to new IDs; resumable per-session import state. |
| `src/core/session-event-bridge.js` | Translates repository domain events into paged/delta runtime messages to bound windows. |
| `test/helpers/memory-logical-driver.js` | Deterministic in-memory repository driver for fast Node unit tests; does not replace real IDB tests. |
| `test/core/order-labels.test.mjs` | Label and relabel tests including adversarial repeated midpoint insertion. |
| `test/core/logical-repository.test.mjs` | Reducer CRUD, labels, counters, live links, write-set/outbox content, bounded cache, disabled shadow behavior. |
| `test/core/mutation-pipeline.test.mjs` | Ring buffer complexity, journal group commit, write-set folding, two-phase label materialization, crash replay points, barriers, rollback/recovery, and label swaps. |
| `test/core/live-placement.test.mjs` | Left/right/group boundary placement examples and duplicate native identities. |
| `test/core/bookmark-shadow.test.mjs` | Outbox coalescing, LIS minimal moves, partial failures, tombstones, external merge, disable/re-enable. |
| `test/core/bookmark-restore.test.mjs` | Fresh IDB restore, legacy mapping, no duplicate mirror on re-export. |
| `test/helpers/chrome-bookmark-simulator.js` | Stateful bookmark mock with `move` pre-removal semantics, generated IDs, and emitted bookmark events for exact unit tests. |
| `test/verify_indexeddb_core.py` | Real Chromium IDB schema, transaction, strict durability, worker termination, and restart tests using isolated database names. |
| `test/verify_indexeddb_live_flows.py` | Real Chromium extension tests for create/navigation/unmount/move/mount/group/session switch with zero bookmark hot-path calls. |
| `test/verify_bookmark_shadow.py` | Real Chromium bookmark shadow export/inbox/restore/disable and in-place URL update tests. |
| `test/benchmark_logical_store.mjs` | Committed parameterized operation-count benchmark for large N (small default for CI, `--n` for manual 1M runs). |

Modify: `src/background.js` (wiring only over time), `src/sidebar.js`, `src/options.html`, `src/options.js`, `src/manifest.json`, `src/mru/chrome-adapter.js`, `src/mru/service.js`, `src/mru/store.js`, `.github/workflows/movement-regressions.yml`, and affected existing test mocks/suites.

---

### Task 1: Low-level IndexedDB driver and in-memory test driver

**Files:**
- Create: `src/core/indexeddb-driver.js`
- Create: `test/helpers/memory-logical-driver.js`
- Test: `test/core/indexeddb-driver.test.mjs`

**Interfaces:**
- `openDatabase(name, version, upgradeCallback, idbFactory = globalThis.indexedDB): Promise<IDBDatabase>`
- `requestToPromise(request): Promise<any>`
- `transactionDone(tx, { durability = 'default' } = {}): Promise<void>` (returns when `complete` fires; rejects on error/abort)
- `makeRange(...)` small helpers wrapping `idbFactory.KeyRange` or global `IDBKeyRange`
- `MemoryLogicalDriver` implements the repository storage primitives with snapshot isolation and atomic commit/rollback for unit tests.

- [ ] **Step 1: Write failing tests** for promise resolution, error propagation, transaction `complete` only after all requests succeed, rollback on thrown error, and strict durability option passing when the test fake supports it.
- [ ] **Step 2: Run** `node --test test/core/indexeddb-driver.test.mjs` and verify failures reference missing exports.
- [ ] **Step 3: Implement** the driver and in-memory test driver with no external npm dependency. Use native `indexedDB` in Chromium production; do not add `fake-indexeddb` just to make Node unit tests pass.
- [ ] **Step 4: Run** the test command and confirm exit code 0.
- [ ] **Step 5: Commit** `feat: add transactional logical storage driver`.

### Task 2: Order labels and local relabel planner

**Files:**
- Create: `src/core/order-labels.js`
- Test: `test/core/order-labels.test.mjs`

**Interfaces:** Use the exact constants and pure functions in Section 6 plus `computeRelabelAssignments(blockIdsInOrder, lower, upper)` returning a `Map<logicalId, label>` where `R = blockIdsInOrder.length`, `step = Math.floor((upper - lower) / (R + 1))`, and the j-th result is `lower + j * step` for `j = 1..R` (callers only invoke this formula when `step >= 1`).

- [ ] **Step 1: Write failing tests** for midpoint boundaries, before-first and after-last behavior, adjacent-integer exhaustion, pure relabel assignment uniqueness and strict bounds, and 10,000 repeated midpoint insertions at the same position with an ordered ID-array oracle (never a Set membership check, which cannot verify order).
- [ ] **Step 2: Run** `node --test test/core/order-labels.test.mjs`; verify red then implement.
- [ ] **Step 3: Add a bounded-work assertion** that every relabel block is at most `RELABEL_BLOCK` unless an explicitly simulated full-container boundary exhaustion occurs, and that repeated single-point insertion performs a bounded amortized number of label assignments per operation (e.g. assert total assignments over 10,000 operations is below an explicit constant multiple of operations, not a wall-clock threshold).
- [ ] **Step 4: Run** tests and commit `feat: add persistent order labels and relabel planner`.

### Task 3: Production `LogicalStore` schema and indexes

**Files:**
- Create: `src/core/logical-store.js`
- Test: `test/verify_indexeddb_core.py`

**Interfaces:** `class LogicalStore` with constructor `{ databaseName = 'infinitabs-core', idbFactory = globalThis.indexedDB }`, `open()`, `close()`, `read(storeName, key)`, `getByIndex(storeName, indexName, key)`, `queryContainerPage(containerId, options)` implemented directly with `byContainerLabel` cursors, and transaction helpers used by repository. Database schema must exactly match Section 5 (stores, key paths, indexes).

- [ ] **Step 1: Write** Python Playwright test that opens an isolated database name inside a real Chromium page/worker, verifies object store names, `keyPath`s, unique index on `byContainerLabel`, and cursors returning exact label order.
- [ ] **Step 2: Run** test against baseline and verify it fails because `LogicalStore` is absent.
- [ ] **Step 3: Implement** schema and driver methods; verify cursor pagination never fetches more than requested items plus one lookahead item.
- [ ] **Step 4: Test strict transactions** by throwing inside a transaction that writes a `nodes` row, an `exportOutbox` row, and deletes an `opJournal` row, verifying none of the writes and none of the deletion take effect after abort. Also verify `opJournal` exists with keyPath `seq`.
- [ ] **Step 5: Run** `python test/verify_indexeddb_core.py --artifacts-dir <temp dir>` with bundled Chromium and commit `feat: add IndexedDB logical store schema`.

### Task 4: `LogicalRepository` and persistent serial mutation pipeline (`opJournal`)

**Files:**
- Create: `src/core/mutation-pipeline.js`
- Create: `src/core/logical-repository.js`
- Test: `test/core/mutation-pipeline.test.mjs`
- Test: `test/core/logical-repository.test.mjs`

**Interfaces:** `MutationPipeline` with `init()`, `enqueue({ kind, writes | command, strict = false }): { seq, durable, materialized }`, `materializePending(): Promise<void>` (exporter/read barrier), `getPendingCount()`, and `close()`. `LogicalRepository` follows Section 7 exact `MutationReceipt` signatures and `onDomainEvent(listener)`. Outbox coalescing in write sets remains active whether Smart Bookmark Shadow is enabled or disabled.

- [ ] **Step 1: Write pipeline failing tests** for ring buffer O(1) amortized push/pop without `Array.shift`, group journal commit writing all K rows in one transaction, and `durable` resolving on journal commit while `materialized` remains pending until main-table materialization.
- [ ] **Step 2: Write crash-point tests** for: kill after journal commit before materialization → replay applies exact write-set values and deletes rows; kill during materialization transaction → node/outbox writes and journal deletions all roll back and replay succeeds; two records swapping labels in one batch → temporary negative labels prevent unique-index collision; repeated writes to same node in a batch → folded last value wins with correct final revision and outbox state.
- [ ] **Step 3: Write failure tests** for journal transaction failure (simulated quota/abort): `durable` rejects, `unmount` callers do not close native tabs, caches rebuild from committed IDB and replay only durable pending journal rows, and corrective deltas reach subscribers. Test startup with new operations arriving during replay: they receive higher `seq` and execute only after replay completes.
- [ ] **Step 4: Write reducer tests** for stable logicalId across moves/grouping, `revision` increments only on semantic changes, relabel producing zero outbox writes and no revision increment, create+delete of unexported node removing its queued upsert, repeated move collapsing outbox to one row, group counters, nativeTabId moving from A to B clearing A’s link, cross-session group move updating descendant `sessionId` without child outbox rows, group cycle rejection, and default child-preserving group deletion.
- [ ] **Step 5: Test page and neighbor queries** with 20,000 preloaded nodes using bounded caches plus indexed queries; assert hot cache moves are O(1) map/pointer updates and `getAdjacentInContainer`/`getContainerPage` do not scan a full container.
- [ ] **Step 6: Implement** `mutation-pipeline.js` and repository reducer methods using Section 7 and Part IX exact rules. Enforce that no other module writes `nodes` or `liveLinks` directly.
- [ ] **Step 7: Run** `node --test test/core/mutation-pipeline.test.mjs test/core/logical-repository.test.mjs` and commit `feat: add WAL-backed mutation pipeline and logical repository`.

### Task 5: Native placement resolver and live tab synchronizer

**Files:**
- Create: `src/core/live-placement.js`
- Create: `src/core/live-tab-sync.js`
- Test: `test/core/live-placement.test.mjs`

**Interfaces:**
- `resolveNativePlacement({ nativeTab, windowTabs, sessionId, targetContainerId, getNode, getGroupNode, liveByNativeTabId })` returning `{ containerId, anchorLogicalId, relation }`.
- `LiveTabSync` class accepting `{ chrome, repository, ownership, sessionService, eventBridge, mru }` with `start()`, `stop()`, `attachNativeTab`, `detachNativeTab`, `unmountLogicalIds(logicalIds)`, `focusOrMountLogicalTab(windowId, logicalId)`, and `syncWindowNativeFacts(windowId)`.

- [ ] **Step 1: Write placement tests** for every rule and example in Section 8, including saved-only prefix and suffix cases, root/group boundaries, missing anchor fallback, and native duplicate URLs mapping by native tab ID.
- [ ] **Step 2: Write sync tests** with stateful native mocks showing unmount awaits strict journal `receipt.durable` before `chrome.tabs.remove` and never waits for full `nodes` materialization; killing the worker immediately after journal durability before materialization still restores exact metadata on replay. Also test `lastPersistedUrl`/`lastPersistedTitle` markers update only on materialization, allowing redundant `nodes` writes to be skipped while journal durability still governs unmount. Test unexpected close keeps logical records, mount uses pending token and creates no second logical node, metadata updates do not call bookmark APIs, and programmatic native moves do not feed back into logical moves.
- [ ] **Step 3: Implement** `live-placement.js` and `live-tab-sync.js` by adapting existing `LiveTabOwnership`, `tabImportQueue`, group-removal classification, and late native checks. Keep ownership reference counting and per-tab queue semantics.
- [ ] **Step 4: Run** tests and commit `feat: add incremental live tab synchronization`.

### Task 6: Bookmark gateway and minimal diff planner

**Files:**
- Create: `src/core/bookmark-gateway.js`
- Create in `src/core/bookmark-shadow.js` only the pure planner exports initially: `coalesceOutbox`, `computeMinimalOrderDiff`, `applyLocalMoveIntents`.
- Create: `test/helpers/chrome-bookmark-simulator.js`
- Test: `test/core/bookmark-shadow.test.mjs` (planner portion first)

**Interfaces:**
- `BookmarkGateway` methods `get(id)`, `getChildren(id)`, `getSubTree(id)` (only restore/importer may call getSubTree), `create(details)`, `update(id, changes)`, `move(id, destination)`, `remove(id)`, and event subscription helpers.
- `computeMinimalOrderDiff(currentBookmarkIds, desiredBookmarkIds): { keepIds: Set<string>, moveIds: string[] }` where both input arrays contain only bookmark IDs present in both sides (creates/deletes are handled separately). It computes an LIS of `currentBookmarkIds` positions in `desiredBookmarkIds`, returns those IDs in `keepIds`, and returns the remaining IDs in `moveIds`. Apply moves only for `moveIds`: initialize `workingFull = [...currentBookmarkIds]` and `placedIds = new Set(keepIds)`; iterate non-keep IDs in `desiredIds` order, find the first later desired ID already in `placedIds`, remove the moving ID from `workingFull` and insert it immediately before that anchor (or append if none), update the index map after each operation, and add the moved ID to `placedIds`. Recompute bookmark indices against `workingFull` after removal so pre-removal semantics are satisfied without stale index arithmetic.

- [ ] **Step 1: Write tests** that verify `bookmarks.move` mock adjusts indices exactly like Chromium pre-removal behavior, LIS never moves already-ordered items, and diff never asks to delete and recreate unchanged bookmark IDs.
- [ ] **Step 2: Test coalesced move and order-merge semantics** including external reorder of clean items plus local move of a dirty item in the same container.
- [ ] **Step 3: Implement** planner and simulator; assert desired and current final arrays equal after simulated operations.
- [ ] **Step 4: Run** `node --test test/core/bookmark-shadow.test.mjs` and commit `feat: add bookmark diff and order merge planner`.

### Task 7: BookmarkShadowCoordinator export, settings, and disable lifecycle

**Files:**
- Complete: `src/core/bookmark-shadow.js`
- Test: extend `test/core/bookmark-shadow.test.mjs`
- Test: `test/verify_bookmark_shadow.py` (export portion)

**Interfaces:** `class BookmarkShadowCoordinator` with `init()`, `setEnabled(boolean): Promise<void>`, `scheduleFlush()`, `flushNow(): Promise<ShadowStatus>`, `notifyDomainEvent(event)`, `getStatus()`, and `restoreFromBookmarks(request)`. Use settings defaults in Section 10.1. All outbox/base writes must follow Section 10.2 exact conditional rules.

- [ ] **Step 1: Write failing tests** for in-place URL update with unchanged bookmark ID, outbox create+move+delete coalescing, partial failure retaining remaining outbox, new edit during export surviving conditional outbox deletion, and bounded batch yielding. Test that exporter calls `materializePending()` before reading outbox. Test the fast semantic-anchor path on 20,000-item containers with 5 dirty items: no whole-container IDB label rewrite and no LIS run, only targeted anchor reads/writes, and conflict-path fallback on overlapping external reorder.
- [ ] **Step 2: Test global disabled behavior:** set `enabled=false`, run 100 logical creates/moves/metadata updates/unmounts, assert zero calls to every bookmark method and zero inbox changes to IDB, and assert outbox has at most one record per distinct dirty logical node.
- [ ] **Step 3: Test re-enable:** after disabled edits, re-enable and verify dirty outbox items export to their existing or new bookmark locations and no stale IDB record is overwritten by bookmark content.
- [ ] **Step 4: Implement** coordinator and run unit tests.
- [ ] **Step 5: Implement** real Chromium test verifying session subfolder creation for every session when enabled, bookmark count equals logical count after clean flush, and navigation updates the same bookmark ID’s URL.
- [ ] **Step 6: Run** tests and commit `feat: implement Smart Bookmark Shadow exporter`.

### Task 8: Bookmark inbox and three-way external reconciliation

**Files:**
- Extend: `src/core/bookmark-shadow.js`
- Extend: `test/core/bookmark-shadow.test.mjs`
- Extend: `test/verify_bookmark_shadow.py`

**Interfaces:** Internal `ingestBookmarkEvent(type, args)`, `reconcileInboxBatch()` implementing Section 10.3 exactly. Import-origin repository writes bypass outbox insertion.

- [ ] **Step 1: Write tests** proving own exported `onChanged` events do not echo into IDB or generate more outbox entries, and repeated runs converge with zero pending conflicts.
- [ ] **Step 2: Test external edits:** unmounted URL change imported; live URL change never navigates native tab; unrelated external reorder survives a local content-only export; manual bookmark added in a managed folder is imported once with its bookmark link and no duplicate; bookmark outside InfiniTabs root is ignored.
- [ ] **Step 3: Test deletion confirmations:** default external bookmark removal creates a pending conflict, keeps logical record, and does not immediately recreate bookmark; resolving “restore bookmark” creates a new bookmark and mapping, resolving “delete logical” deletes only after explicit confirmation. Whole session folder removal sets `missing-folder` and does not wipe IDB. Also test group deletion with preserved children: every child bookmark is moved to the surviving parent folder before folder removal, and a non-empty group folder is never passed to `bookmarks.remove`.
- [ ] **Step 4: Implement** inbox reconciliation and run all tests.
- [ ] **Step 5: Run** Chromium integration tests with external bookmark changes made through a separate page using `chrome.bookmarks` (not internal extension methods) and commit `feat: reconcile external bookmark changes safely`.

### Task 9: Bookmark importer and legacy migration

**Files:**
- Create: `src/core/bookmark-importer.js`
- Create: `src/core/legacy-migration.js`
- Test: `test/core/bookmark-restore.test.mjs`
- Test: `test/verify_indexeddb_core.py` (restart/reinstall section)

**Interfaces:**
- `importAllSessionsFromBookmarks({ repository, gateway, mode }): Promise<{ sessionMap, logicalMap }>` for initial empty IDB.
- `restoreSessionFromBookmarkFolder({ sessionId, bookmarkFolderId, backupCurrent = true, confirmed = true })` which rejects without `confirmed === true`.
- `runLegacyMigration({ repository, chrome, mru })` converting mappings in Section 11.3 and recording resumable completion in `meta`.

- [ ] **Step 1: Write tests** for fresh IDB importing bookmark folders and labels, base fields initialized, outbox empty, and second flush issuing zero bookmark writes.
- [ ] **Step 2: Write tests** that old `windowToSession` and workspace session IDs (legacy bookmark folder IDs) become UUID session IDs and workspace snapshots still resolve via `repository.getSession`.
- [ ] **Step 3: Test migration interruption** after one session completes and halfway through the next; verify resume neither duplicates nodes nor touches bookmark folders, and removes only partial IDB session rows.
- [ ] **Step 4: Implement** importer and migration and run tests.
- [ ] **Step 5: In real Chromium**, close browser, copy only the profile’s bookmark storage files to a fresh test profile without the old IndexedDB, launch with the extension, and verify full restore from bookmarks and identical logical order. Use a fresh profile per run and record exact tested Chromium behavior in `test/verification/bookmark-shadow.md`.
- [ ] **Step 6: Commit** `feat: add bookmark recovery and legacy migration`.

### Task 10: Sidebar delta protocol and event bridge

**Files:**
- Create: `src/core/session-event-bridge.js`
- Modify: `src/background.js` message handlers (initial adapter only)
- Test: `test/core/session-event-bridge.test.mjs`

**Interfaces:** Exact runtime messages in Section 12. Event bridge listens to repository domain events and sends deltas only to windows whose `windowToSession` equals the event’s `sessionId`. Stale revisions ignored in client tests.

- [ ] **Step 1: Write tests** verifying `GET_CONTAINER_PAGE` returns pages and never a full N array, domain events reach only bound windows, unrelated session events do not send messages, and live-only events carry no N tab list.
- [ ] **Step 2: Implement** bridge and message cases; keep legacy full-state message only as an isolated temporary compatibility adapter until Task 11 replaces sidebar consumption.
- [ ] **Step 3: Run** tests and commit `feat: add paged session deltas protocol`.

### Task 11: Sidebar incremental model and bounded rendering

**Files:**
- Modify: `src/sidebar.js`, `src/sidebar.html` (only if needed for viewport structure), `src/styles.css` (virtual row positioning/variables)
- Test: `test/verify_sidebar_core_deltas.py` (new real Chromium test)
- Test: `test/sidebar-core-view.test.mjs` (pure view model tests)

**Interfaces:** `SidebarSessionView` (can be a class in `src/sidebar-session-view.js` imported by `sidebar.js`) with `loadInitial()`, `applyDelta(message)`, `loadPage(direction)`, `setSearch(query)`, and `getDomRowCount()`. Keep active live highlight distinct from keyboard cursor and current selection.

- [ ] **Step 1: Write pure view tests** for upsert/move/delete/live/active deltas with revisions, offscreen delta without fetching N items, anchor reference insertion, and delta ordering. Include relabel-free group reorder.
- [ ] **Step 2: Implement** `src/sidebar-session-view.js` and integrate into `sidebar.js` replacing hot-path `STATE_UPDATED`, full `haveTabsChanged`, and N-item `renderSession` sorting. Preserve existing context menu, unmount, move, settings, search UX, and theme classes by adapting handlers to logical IDs.
- [ ] **Step 3: Implement** bounded DOM rendering: for a synthetic 50,000-item session in Chromium tests, DOM row count remains bounded by the specified visible+overscan cap and a single node metadata change updates at most that row’s node (or visible row wrapper), not every row.
- [ ] **Step 4: Test** that moving an unmounted logical tab does not call `getSubTree` and that active switching in sidebar is not perceptibly delayed by storage operations.
- [ ] **Step 5: Run** existing sidebar Playwright flows and commit `feat: render logical tabs incrementally from IndexedDB`.

### Task 12: Session service, workspace persistence, and background wiring

**Files:**
- Create: `src/core/session-service.js`
- Modify: `src/background.js` (replace `loadSessionFromBookmarks`/`reloadSessionAndPreserveState` callers; remove legacy hot-path code once all consumers use repository)
- Test: update `test/test_move_logical_tabs.js`, `test/test_active_tab_sync.js`, `test/test_switch_session.js`, `test/test_startup_restore.js`, `test/test_add_new_tab.js` and group lifecycle fixtures to run against repository-backed background

**Interfaces:** `SessionService` methods `createSession`, `bindWindowToSession`, `switchSession`, `renameSession`, `saveTabsBeforeUnloading`, `getWorkspaceSnapshot`, `restoreWorkspace`, and `isWorkspaceTrivial`. `saveTabsBeforeUnloading` returns after the strict `opJournal` commit (`receipt.durable`), never bookmark flush and never waiting for full materialization.

- [ ] **Step 1: Update regression oracles before implementation** so `test_move_logical_tabs.js` asserts `logicalId` and bookmark mapping stability instead of the old assertion that reload regenerates IDs. Assert ordinary operations issue zero `getSubTree` calls.
- [ ] **Step 2: Run** those tests and confirm expected failures against old code.
- [ ] **Step 3: Implement** `session-service.js` and wire `background.js` to instantiate `LogicalStore`, `LogicalRepository`, `LiveTabSync`, `BookmarkShadowCoordinator`, `SessionEventBridge`, and `SessionService` behind a single `init()` promise. Keep comments explaining MV3 wake and operation ownership.
- [ ] **Step 4: Remove** ordinary `reloadSessionAndPreserveState` calls from creation, movement, group changes, and navigation. Retain bookmark loading only in `bookmark-importer.js` / explicit restore.
- [ ] **Step 5: Run** all adapted Node regressions and real Chromium movement tests; commit `feat: make IndexedDB primary for sessions and live sync`.

### Task 13: MRU logical identity and bounded catalog

**Files:**
- Modify: `src/mru/store.js`, `src/mru/service.js`, `src/mru/chrome-adapter.js` (and `src/mru/view.js`/`popup.js` only if key field names require it)
- Test: adapt `test/verify_mru_switcher.py` and add `test/core/mru-logical-identity.test.mjs`

**Interfaces:** Follow Section 13 exactly. All public MRU message keys remain `tab:<logicalId>` and `deleted:<recoveryId>` so popup code and keyboard selection continue to work. `MruChromeAdapter` receives repository and session callbacks from `background.js`.

- [ ] **Step 1: Write tests** with Smart Bookmark Shadow disabled proving MRU records, opens, searches bounded visits, and restores deleted logical tabs without calling any bookmark method.
- [ ] **Step 2: Test recency migration** from old `visit:<bookmarkId>` records via `shadowLinks`, asserting keys are converted once and no bookmark IDs are needed afterward.
- [ ] **Step 3: Test large-session catalog bound** with 100,000 unvisited logical items and 50 MRU visits: catalog fetches only visit/current/live working-set items, not 100,000 nodes.
- [ ] **Step 4: Implement** changes and run MRU browser tests. Commit `feat: decouple MRU from bookmark storage`.

### Task 14: Options, manifest, and shadow controls

**Files:**
- Modify: `src/manifest.json`, `src/options.html`, `src/options.js`, and options styling if shared styles need it
- Test: `test/verify_bookmark_shadow_settings.py`

**Interfaces:** `chrome.storage.local` key `bookmarkShadow` defaults in Section 10.1 and runtime messages `GET_BOOKMARK_SHADOW_STATUS`, `SET_BOOKMARK_SHADOW_ENABLED`, `FLUSH_BOOKMARK_SHADOW`, `LIST_BOOKMARK_RESTORE_SOURCES`, `RESTORE_SESSION_FROM_BOOKMARKS`, `LIST_BOOKMARK_CONFLICTS`, `RESOLVE_BOOKMARK_CONFLICT`.

- [ ] **Step 1: Add** `"unlimitedStorage"` to manifest and verify no native or idle permissions are added.
- [ ] **Step 2: Implement** options controls with exact defaults and warnings. Disabling requires a nonblocking explanatory status (or confirm dialog) that clearly states bookmarks become stale; it never silently re-enables.
- [ ] **Step 3: Test** toggling in a real Chromium profile: disabling stops all bookmark calls from live actions, explicit restore still works when disabled, and re-enabling reconciles outbox without importing stale bookmark data over newer IDB.
- [ ] **Step 4: Commit** `feat: add Smart Bookmark Shadow settings and controls`.

### Task 15: Large-scale operation-count benchmark and failure-injection suite

**Files:**
- Create: `test/benchmark_logical_store.mjs`
- Create: `test/verify_indexeddb_live_flows.py` and extend it for fault injection
- Test: CI and manual runs

**Interfaces:** Benchmark CLI accepts `--n <count>` (default 100,000 in Node in-memory driver), `--live <count>` (default 20), and `--operations <count>` (default 2,000). It outputs JSON counters and `process.exit(1)` on invariant failure.

- [ ] **Step 1: Instrument repository driver counters** (rows read/written by primary key, cursor rows visited, container full scans, `getSubTree` calls). Instrumentation is test-driver-only, not a production API.
- [ ] **Step 2: Assert for fixed M and varying N** (e.g. N=10,000, 100,000, 1,000,000) that cursor rows visited per ordinary create/move and metadata update are bounded by a small constant independent of N and container full scans are zero. Wall-clock time may be printed for information, never used as the only scalability assertion.
- [ ] **Step 3: Run manual N=1,000,000 benchmark** in an isolated local process with adequate memory, store summary evidence in a committed `test/verification/indexeddb-core.md` (command, environment, operation counts, peak memory measurement method and limitation), and do not require a 1M dataset on every CI run.
- [ ] **Step 4: Fault injection in Chromium** for worker termination before journal commit, immediately after journal commit before materialization, and inside a materialization transaction deleting multiple journal rows; worker termination after bookmark create before mapping; partial bookmark move failure; external reorder during export; and extension reload with live tabs. Assert recovery with no lost logical IDs, exact write-set replay, no duplicate materialization, and no uncontrolled bookmark loops.
- [ ] **Step 5: Commit** `test: add large scale and fault injection coverage`.

### Task 16: CI, documentation, and final cutover

**Files:**
- Modify: `.github/workflows/movement-regressions.yml`
- Modify: `test/mock_chrome.js` and fixtures only where needed to support repository and shadow APIs
- Create: `test/verification/indexeddb-core.md` and `test/verification/bookmark-shadow.md`
- Modify: `README.md` or user-facing docs if they still claim bookmarks are the operational database

- [ ] **Step 1: Update CI Node loop** to run all `test/core/*.test.mjs` via `node --test test/core/*.test.mjs` (check shell glob behavior on Ubuntu and Windows; if glob portability is a concern, use a committed runner script `test/run_core_tests.mjs` that enumerates files deterministically and calls `node --test`). Add new Chromium scripts to the existing pinned Ubuntu/Node 22/Playwright 1.59 workflow.
- [ ] **Step 2: Keep old bookmark full-reload code absent from production hot paths.** Verify with repository grep in CI or a committed test that `src/core` never calls `loadSessionFromBookmarks` or `reloadSessionAndPreserveState` and `background.js` has no remaining caller outside the importer/restore path.
- [ ] **Step 3: Run** all Node unit and legacy adapted tests, Python oracle tests, and new Chromium suites on exact candidate head. Run with Smart Bookmark Shadow both enabled and disabled.
- [ ] **Step 4: Perform live verification** in a disposable headed Chromium profile covering create/navigation/unmount/move/mount/group/session switch, close/reopen browser, worker restart, shadow disable/re-enable, and restore after simulated loss of IndexedDB.
- [ ] **Step 5: Complete** `test/verification/*.md` with exact commands, candidate commit, environments, pass/fail results, unverified platforms (Firefox/Safari if untested), and deferred items. Update user-facing storage description to state IndexedDB is primary and bookmarks are optional shadow snapshots.
- [ ] **Step 6: Commit** focused documentation/test adjustments with conventional commit messages and full attribution per repository rules. Only then request milestone integration through the approved PR/squash process.

---

## Part VII — Review focus and acceptance criteria

### 17. Highest-risk review focus items (each has an explicit test owner above)

1. **Worker death after bookmark create but before bookmarkId mapping commit** → duplicate bookmark risk. Owner: Task 15 fault-injection test plus Task 7 claim/reconciliation logic; acceptable fallback is a reported recoverable shadow discrepancy, never a folder wipe.
2. **Local edit during an in-flight export** → premature outbox clearing or stale base overwriting new revision. Owner: Task 7 conditional outbox deletion test using revision/seq mismatch.
3. **External reorder plus local reorder of different items in the same container** → local full order write erasing external changes. Owner: Task 6 and Task 8 order merge tests asserting clean items retain external order and dirty items take local positions.
4. **Order-label relabel mistaken for semantic position changes** → thousands of unnecessary bookmark moves. Owner: Task 4 test asserting zero outbox and zero revision increments from pure relabel, and Task 7 test asserting zero `bookmarks.move` calls for label maintenance.
5. **MRU or workspace code reintroducing a full catalog/session load** → O(N) memory or bookmark reads when shadow is disabled. Owner: Task 13 bounded catalog test and Task 12 `getSubTree` call assertions.
6. **Unmount closes after journal commit assumption but journal write failed or replay was skipped on startup** → loss of last metadata or wrong state on restart. Owner: Task 5 unmount tests with failing journal transaction and worker kill after journal commit before materialization, plus startup replay ordering tests in Task 4.
7. **Native group events during programmatic sidebar move mistaken for Ungroup** → group membership oscillation. Owner: adapted group lifecycle tests in Task 12 plus Task 5 ownership tests.

### 18. Functional acceptance criteria

The redesign is complete only when all of these are demonstrated on the same exact candidate head:

- All session and logical data for normal browsing is read and written in IndexedDB. Bookmark subtrees are not loaded on hot paths.
- `logicalId` is stable across every operation and process/worker restart. No runtime flow calls `reloadSessionAndPreserveState` for ordinary operations.
- Every native live tab maps to a logical record with a persistent UUID `logicalId`; unloading leaves the logical record. Mounting an existing logical record uses its stored data and creates no bookmark or duplicate logical node.
- Placement follows left-live-anchor first, right-live-anchor fallback, group boundaries, and saved-only neighbor preservation.
- All sessions are mirrored to bookmark subfolders when shadow is enabled. Content updates use `bookmarks.update` on the existing bookmark ID. Exports are coalesced and do not delete/re-add whole folders.
- Shadow global toggle defaults to true. When disabled, bookmark API call count is zero for all tested operations and all core functionality, including MRU and session switching, works without bookmarks.
- Re-enable reconciles coalesced changes without overwriting newer IndexedDB state from stale bookmarks.
- External bookmark changes are detected through bookmark events. Conservative defaults are honored and conflicts are recorded rather than silently dropping data.
- When IndexedDB is absent, sessions are recovered from bookmark session subfolders with correct group structure, order, URLs, titles, and bookmark links. Initial export after restore performs zero unnecessary writes.
- Live unmount commits the latest metadata checkpoint into strict `opJournal` state before closing native tabs and relies on startup journal replay rather than full materialization latency. Worker/browser restart recovers live associations using only the small live set rather than scanning N logical nodes.
- Sidebar applies incremental deltas and keeps DOM rows bounded independently of N in large synthetic sessions.
- Existing adapted movement, mounting, active/reload, session switch, startup restore, and MRU Chromium flows pass on exact head, and new IDB/shadow tests pass.

### 19. Sources and verified facts used in this design

Repository sources:

- `AGENTS.md` (worktree immutability, branch rules, complexity, comments, test commits, PR rules).
- `docs/original_prompts/infinitabs-tabs-sessions-management-extension-prompt_20251122.md` (logical tabs vs live tabs, bookmark durability intent, left-neighbor rule with giraffe/bird/dog/fish/cat example, close keeps logical tab, session model).
- `docs/original_prompts/infinitabs-tabs-sessions-management-extension-specfile_20251122.md` (Section 6.3 incremental `onCreated` pseudocode; Section 6.5 order heuristic).
- `src/background.js` at `e1e69f3edff439f769573f0f1a7426c09a243296`: `loadSessionFromBookmarks`, `reloadSessionAndPreserveState` (already has `previousByBookmark` Map), `syncExistingTabsInWindowToSession`, `tabs.onCreated`, `tabs.onMoved`, `init`, `saveTabsBeforeUnloading`, and workspace functions.
- `src/sidebar.js` at same commit: `haveTabsChanged`, `onMessage` (`STATE_UPDATED`), `renderSession`.
- `src/mru/chrome-adapter.js`, `src/mru/service.js`, `src/mru/store.js` at same commit.

External verified sources:

- Chromium `BookmarkModel::Move` and `ScheduleSaveForNode` (`components/bookmarks/browser/bookmark_model.cc` at Chromium commit `6b0364ccb83a1866db54275f3ff86d57327cbaeb`): move calls old/new parent `ScheduleSaveForNode`; move also schedules observers.
- Chromium `BookmarkStorage` (`components/bookmarks/browser/bookmark_storage.cc` and `.h` at same Chromium commit): `kSaveDelay` is 2500 ms, `ScheduleSave` uses `ImportantFileWriter`, `EncodeModelToDict` encodes the full relevant bookmark model before JSON serialization. Backup file behavior is in the same file.
- Chromium bookmark node child storage (`components/bookmarks/browser/bookmark_node.cc`): child `std::vector` insert/erase and `GetIndexOf` linear scan.
- Chrome Bookmarks extension schema (`chrome/common/extensions/api/bookmarks.json` at same Chromium commit): `onCreated`, `onRemoved`, `onChanged` (title/URL), `onMoved` (old/new parent and indices), `onChildrenReordered`, `onImportBegan`, `onImportEnded`.
- Chrome extension storage documentation (`https://developer.chrome.com/docs/extensions/reference/api/storage` and `https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies`): `storage.local` quota 10 MB without `unlimitedStorage`, cleared when extension is removed; `storage.session` memory-only; `unlimitedStorage` exempts from quota and eviction; web storage such as IndexedDB is accessible in service workers and shared across extension origin contexts; Chrome documentation states extension web storage is not cleared by clearing browsing data.
- IndexedDB transaction documentation (`https://developer.mozilla.org/en-US/docs/Web/API/IDBDatabase/transaction`): `durability: 'strict'` flushes to persistent storage before transaction complete, and `'relaxed'` is available for faster less critical transactions.
- Chrome native messaging documentation was consulted and explicitly rejected by user decision; it is not part of this plan.

## Part VIII — Execution handoff prompt for the next lead agent

If you are the receiving agent, use this instruction:

> Read `docs/infinitabs-core-redesign-handoff.md` completely and read `AGENTS.md`. Work in a fresh worktree from current `main`, never in the root or another agent’s worktree, and preserve user changes. Implement the plan in Tasks 1–16 using TDD, small reviewable PRs, independent review, and exact-head verification. IndexedDB is the primary logical store with persistent order labels and an ordered index—not a persistent linked list and never a regenerated `logicalId` model (the bounded hot cache may hold transient neighbor links). Domain mutations go through `MutationPipeline`: O(1) bounded in-memory updates immediately, durable `opJournal` group commits, and sequential atomic materialization that deletes journal rows in the same transaction. Unmount awaits `receipt.durable`, not full materialization. Every session is mirrored by Smart Bookmark Shadow by default; global disable must result in zero bookmark calls while IndexedDB and MRU continue to work. Keep `logicalId` UUID-based and `bookmarkId` only in shadow links. Do not reduce the design back to periodic session reload or delete-and-recreate bookmark folders. Do not resume unrelated backlog PRs until the user re-prioritizes them.

---

## Part IX — Persistent serial queue with write-ahead journaling (binding architecture and complete rationale)

This part records the full architecture discussion requested by the user and makes it binding. It explains **why** we use a persistent queue with write-ahead journaling, **how** it decouples in-memory O(1) operations from slower materialized IndexedDB writes, and **how** it preserves atomicity and crash recovery.

**Why we are doing this:** Directly awaiting a full domain transaction on every operation couples interactive latency to `nodes` and index writes. A pure in-memory queue decouples latency but loses queued operations if the MV3 service worker dies. A persistent serial queue with write-ahead journaling (`opJournal`) lets the in-memory model run at O(1) expected/amortized cost while guaranteeing that once the journal transaction commits, the operation is durable and recoverable even if it has not yet been materialized into the main tables.

An additional IndexedDB rule drives the implementation: **an IndexedDB transaction must not be held open across arbitrary non-IDB `await` calls or timers**, because the browser can auto-commit an idle transaction. The materializer therefore computes or folds all record values **before** opening the transaction, submits all its requests synchronously inside the transaction callback (with no intervening non-IDB await), and then awaits `transactionDone`. Never write half of a write set, await an external service, and resume later in the same transaction.

### 1. The architecture

Separate the pipeline into three stages:

```text
Producer (live-tab event, sidebar action, MRU, etc.)
        │
        │ synchronous call, O(1) amortized
        ▼
1. In-memory reducer
    - validates operation
    - computes resulting record values
    - updates hot in-memory model immediately
    - creates a write-set payload for persistence
    - enqueues { seq, writeSet } into a ring buffer
        │
        ├─ returns immediately to caller / UI
        │
        ▼
2. Journal writer (serial async consumer)
    - writes the queued { seq, writeSet } records into IDB `opJournal`
    - writes them in one or a few IDB transactions (group commit)
    - when journal transaction commits:
          operation is durable and replayable
        │
        ▼
3. Materializer (same serial pipeline, later stage)
    - reads pending journal entries in sequence order
    - applies their writes to `nodes`, `liveLinks`, `exportOutbox`, etc.
    - deletes those journal entries in the SAME transaction
    - commits once
```

The two promises exposed by `enqueue` correspond to different stages:

```javascript
{
  seq,
  durable: Promise,        // resolves when the journal write commits
  materialized: Promise    // resolves when main tables are updated and journal row deleted
}
```

`MutationPipeline.enqueue` in the runtime returns an object whose `durable` and `materialized` promises are shared per `seq`. When a journal group transaction commits, the pipeline resolves `durable` for every `seq` included in that transaction. It does not resolve `materialized` until the later domain/outbox transaction commits. Callers await whichever barrier an operation actually needs.

### 2. The atomicity trick: write materialized state and delete the journal row in one transaction

Suppose a queued operation contains these writes:

```text
put node X with containerId = G and new label
put updated group counter
put coalesced exportOutbox entry for X
delete old liveLink if applicable
```

The materializer performs all of those writes **and deletes journal row `seq`**, inside one IndexedDB transaction.

The outcomes are only:

| Crash timing | Database state after restart |
|---|---|
| Crash before journal write commits | Operation never became durable; in-memory uncommitted update is discarded on restart. |
| Crash after journal write commits, before materialization commits | Journal row still exists. Startup replays it. Main tables and journal deletion are rolled back together. |
| Crash after materialization commits | Materialized records and journal-row deletion are both committed. No replay is needed. |

There is no state where the journal entry is deleted but its materialized writes were lost. No separate `applied` boolean is required; row deletion and data application share one atomic transaction.

#### Why the write-set payload makes replay deterministic

Each journal entry contains the **already-computed record values**, not a request to “recompute the move later”:

```javascript
{
  seq: 812,
  writes: [
    { store: 'nodes', key: 'logical-X', op: 'put', value: { /* newNodeFields, label: 1572864 */ } },
    { store: 'exportOutbox', key: 'logical-X', op: 'put', value: { /* outboxFields, seq: 405 */ } }
  ]
}
```

On replay, the pipeline applies those exact values in journal sequence order. It does not need to rediscover labels from whatever state the database happens to have later. This makes replay deterministic, ordered, and idempotent in final effect because repeated `put(key, value)` of the same value converges to the same value. For the rare `kind: 'command'` cold operation whose base record was not in cache, the transaction reads its base values inside the materialization transaction itself, computes writes there without yielding to non-IDB awaits, writes them, and deletes the command row in that same transaction. A crash before commit rolls back the read-state writes together, so retry sees the same base state.

### 3. In-memory label order: D labels plus a bounded working-set cache

For the in-memory model, use:

```text
Map<logicalId, CachedNode>    for O(1) expected lookup by logicalId

CachedNode:
    logicalId
    containerId
    label                    // persistent D label
    prevInCache              // bounded-cache neighbor, not a persistent link field
    nextInCache
```

The cache is bounded by visible pages and live working-set size, not N.

For placement after an anchor:

1. `Map.get(anchorLogicalId)` gives the anchor in O(1) expected time.
2. `anchor.nextInCache` gives the next cached item in O(1).
3. Compute the D label between their labels in O(1), or relabel a small bounded block.
4. Update a bounded number of cache links and the map in O(1).
5. Emit sidebar deltas immediately.
6. Package the resulting record values into a journal write set and push into the ring buffer.

So the hot in-memory operation is O(1) expected/amortized. The persistent label value is stored in the journal write set and later written to IndexedDB.

**Boundary:** this O(1) claim applies to records in the in-memory working set. An arbitrary cold record among one million unmounted tabs cannot be read from RAM in O(1) if its metadata is not in RAM. Cold operations either go through IndexedDB lookup in the serial consumer after prior materialization barriers or load a page first. That is a memory-capacity limit, not a queue limitation.

### 4. The serial queue must be sequential in effect, not just in call order

JavaScript’s single thread prevents two synchronous reducers from running simultaneously, but `async` functions can interleave at `await`. Therefore:

1. **The reducer is completely synchronous.** No `await` inside the in-memory update. It validates first and either completes its bounded update or fails before mutating. If unexpected failure occurs after partial local mutation, restore the captured bounded undo snapshot before returning.
2. **Only the serial consumer writes domain tables to IndexedDB.** Sidebar, MRU, live-tab listeners, bookmark importer, and bookmark shadow never independently write `nodes` or `liveLinks`.
3. **All new operations go through the same queue**, including operations triggered while recovering the journal.

Use a ring buffer with a head index, not `Array.shift()` because `Array.shift()` is O(n). A ring buffer push and head-pointer advance is O(1) amortized.

```javascript
class SerialMutationPipeline {
    #ring = [];
    #head = 0;
    #running = false;

    enqueue(operation) {
        const seq = this.#allocateSeq();
        // Synchronous, bounded in-memory update:
        const { writeSet, domainDeltas, undoSnapshot } =
            this.#reducer.applyAndCaptureUndo(operation);
        const entry = { seq, writeSet, undoSnapshot, domainDeltas };
        this.#ring.push(entry);          // O(1) amortized
        this.#ensureConsumerRunning();
        return {
            seq,
            durable: this.#makeDurablePromise(seq),
            materialized: this.#makeMaterializedPromise(seq)
        };
    }
}
```

The consumer processes batches in `seq` order and never runs two materialization transactions concurrently. Periodically compact the consumed prefix of the ring array when `#head` is large so consumed slots do not retain write sets in memory.

### 5. Batching journal writes and batching materialization correctly

#### Journal write batching

If several operations arrive before the consumer starts, write their journal rows in one IndexedDB transaction. This is **group commit**: the fixed transaction and flush cost is amortized across K operations. Keep one journal row per logical `seq` so conditional recovery and deletion remain precise. The journal transaction also updates `meta.lastAllocatedSeq` to the batch maximum.

#### Materialization batching and label uniqueness

When materializing K journal entries in one transaction, do not blindly apply all their intermediate values. If operation 1 changes a label and operation 2 changes the same node again, only the final value is needed.

Fold the batch’s write sets by `(storeName, key)` in `seq` order:

- Last `put` for a key wins over earlier `put`.
- Last `delete` wins over earlier `put`/`delete`.
- Folded `exportOutbox` values already reflect the domain reducer’s dirty-flag and latest-revision merge rules.

Because precomputed write sets do not read intermediate database state, the folded final values produce the exact final state after sequential application.

Handle the unique `byContainerLabel` index carefully:

1. In the first pass inside the transaction, delete records being removed and write changed-label `nodes` records with temporary negative labels (`-1`, `-2`, …), freeing old positive labels.
2. In the second pass, write final positive-label `nodes` values and all other final records/outbox values.
3. Delete the K journal rows and update `meta.lastMaterializedSeq`.
4. Commit the transaction once.

If two records swap labels, writing final values one by one could temporarily violate a unique index. Temporary unique negative labels inside the same uncommitted transaction avoid that without exposing intermediate state to readers.

If a batch fails due to a specific entry’s invalid data, do not retry forever as one batch. Keep the journal rows, isolate by halving batches (or falling back to one entry per transaction) to identify a poison command, move that command’s failure information to an error/conflict record, and process remaining valid entries in order. Never mark failed journal rows materialized by deleting them without their domain effect.

### 6. What “durable” means for unmount and other destructive actions

For ordinary live operations, the UI and live model update immediately and `durable` completes in the background.

For destructive actions—most importantly unmounting a native tab—await only the **journal commit**, not full materialization:

```text
1. Compute metadata update and outbox/live updates in memory.
2. Enqueue write set in opJournal.
3. await entry.durable            // strict journal transaction committed
4. Now close native tab with chrome.tabs.remove
```

Suppose the worker crashes immediately after step 3 and before materialization. On next startup:

- `opJournal` still contains the operation.
- Startup replays the journal into `nodes` and `exportOutbox`.
- The logical record is present with the latest URL and title.
- The native tab is already closed, so it remains logically unmounted.
- Nothing is lost.

Therefore unmount never needs to wait for the N-sized `nodes` table write before closing the tab. It only needs the small journal record to be durable. Use `durability: 'strict'` for this critical journal transaction where supported; record in pipeline health when strict durability is unsupported so verification never assumes an unverified flush mode.

There is still a distinction between applying an operation in memory before journal commit (optimistic UI) and after journal commit. If the worker is killed **after memory update but before journal commit**, that in-memory operation was never durable and is lost on restart. Rules to contain this:

- Never perform a destructive native close/delete before `durable` resolves.
- Do not claim “saved to disk” in UI before `durable` resolves.
- If a journal write fails, rebuild affected caches from committed IDB state plus all still-pending durable journal rows, emit corrective deltas, and reject `durable` for the failed batch.
- Do not simply restore only the last single operation’s undo snapshot when several later in-memory operations may depend on it. Rebuilding from committed IDB plus durable pending journal entries gives the exact committed state without speculative dependencies.

### 7. Worker restart and event ordering

A persistent journal only works if startup replay cannot be overtaken by new operations. Use a startup barrier:

```text
Startup:
    open IndexedDB
    read all pending opJournal rows in seq order
    replay/materialize them in batches
    reconcile liveLinks with actual native tabs
    mark queue as ready

Only then:
    release queued native events and UI commands for normal processing
```

Event listeners can be registered early so Chrome does not lose notifications. Their handlers call `enqueue(...)` or hold on a readiness promise. Entries that arrive after the startup sequence watermark receive higher `seq` values and execute after replay.

Sequence initialization:

- Read `meta.lastAllocatedSeq`, `meta.lastMaterializedSeq`, and the maximum `seq` in pending `opJournal`.
- Resume allocating `seq` above the maximum of those three values.

After browser restart, native tab IDs may have changed. Replay domain writes first and then run the small-set `liveLinks` ↔ native tabs reconciliation. Never blindly restore stale native IDs from journal entries without validation. The persisted `lastPersistedUrl`/`lastPersistedTitle` markers in `liveLinks` are updated only during materialization, so after replay they correctly reflect which URL/title values actually landed in `nodes`.

### 8. Interaction with bookmark shadow

`exportOutbox` is updated in the **materialization transaction**, not written to bookmarks directly from the in-memory reducer. That gives:

> **Smart Bookmark Shadow only ever sees materialized, committed IndexedDB state.**

The sequence is:

```text
In-memory model → opJournal durable → nodes + liveLinks + exportOutbox materialized atomically
                                            │
                                            ▼
                              BookmarkShadow reads exportOutbox
```

Before an export pass, the bookmark coordinator awaits `mutationPipeline.materializePending()`, a barrier that resolves once journal entries submitted before the barrier have materialized (or failed with an explicit error). Live operations do not await this barrier.

Bookmark inbox events accepted as external edits to logical data enter the same serial mutation pipeline as journal commands (or precomputed write-set journal entries). Local user operations and external bookmark imports therefore cannot interleave inside `nodes` or label computations.

Bookmark-only tables (`shadowLinks`, `shadowContainers`, `shadowConflicts`) are managed by the bookmark shadow coordinator, provided they never write `nodes` or `liveLinks` directly. Shadow coordinator transactions never run concurrently with domain materialization transactions on overlapping store sets when updating logical mappings; serialize them through a shared transaction scheduler or non-overlapping store ownership.

### 9. Complexity after decoupling

Let **N** = persisted logical items, **J** = pending journal rows (normally small), **K** = journal entries per transaction, and **D** = distinct dirty records after folding.

| Part | Complexity |
|---|---|
| In-memory enqueue into ring buffer | O(1) amortized |
| In-memory lookup by logicalId | O(1) expected Map lookup |
| In-memory move in bounded linked cache | O(1) pointer updates plus bounded label work |
| Label midpoint computation | O(1); occasional bounded local relabel |
| Journal append page work | Expected O(log J) index-page work per small record; J normally small |
| Transaction/flush overhead per operation | Amortized O(1/K) through group commit |
| Materialized `nodes` writes | Expected O(log N) per distinct record after folding, performed in background not on live hot path |
| Materialized batch transaction | One transaction per batch; journal rows deleted atomically in same transaction |
| Unmount wait after continuous metadata persistence | Strict journal transaction durability only; native close after that |
| Full restart replay | O(number of pending unapplied journal operations) |

The expensive O(log N) materialized `nodes` work still exists, but it is removed from the interactive critical path. Unmount relies on the small journal write instead of waiting for all materialized table updates. The queue does not make IndexedDB page operations O(1); it hides their latency from interactive work and amortizes transaction overhead.

#### Explicit in-memory O(1) versus persistent O(log N) summary

- **O(1) expected in memory:** live map lookup, cached neighbor lookup, cached link update, midpoint computation, ring-buffer enqueue, and outbox dirty-flag updates on cached records. These depend on bounded cache size and M, never N.
- **O(log J) journal persistence:** appending to `opJournal`, where J is backlog length rather than total saved tabs. Group commit reduces fixed transaction overhead per operation to O(1/K).
- **O(log N) materialized persistence:** updating the large `nodes` B-tree and its indexes. This occurs sequentially in the background and is coalesced by folding multiple pending writes to the same record into one final record value.
- **O(log N + S) page reads:** uncached page or neighbor queries against `byContainerLabel`, unless satisfied from the hot cache. No full-container scans.

### 10. Implementation obligations added by this architecture

The following are mandatory for implementers, in addition to Task 4 in Part VI:

1. Create `src/core/mutation-pipeline.js` and `opJournal` schema store before converting `LogicalRepository` writes. Never leave a mixed mode where some domain writes bypass the queue.
2. Store complete precomputed write sets for hot operations (`kind: 'write-set'`) so replay never recomputes historical placement. Use `kind: 'command'` only for cold base-dependent operations and execute them inside one IndexedDB transaction without non-IDB awaits.
3. Keep all journal transaction requests inside one `db.transaction()` scope and await only IndexedDB request/transaction completion after submission. Never hold a transaction open while awaiting timers, Chrome APIs, or message promises.
4. Enforce the single writer rule for `nodes` and `liveLinks` in code review and tests. Only `MutationPipeline` invokes `put`/`delete` on those stores.
5. Use `receipt.durable` as the unmount/delete durability barrier, with strict journal durability. Do not revert to waiting for full `nodes` materialization.
6. Serialize `BookmarkShadowCoordinator` behind `materializePending()` before outbox reads. Keep bookmark network/API calls outside all IndexedDB transactions.
7. Test every crash boundary explicitly, including: before journal commit, after journal commit before materialization, mid-materialization transaction abort, during batch isolation after a poison command, and during startup replay with newly arriving native events.


---

## Part X — Verified foundation interfaces and Phase-2 domain-port contract

This section records the exact interfaces verified in the combined integration tree (storage/pipeline merge `c1fb126cfaf92f04871ad4aacc24f33241843c21`, bookmark merge `999a3398178ba448ec0b84fe6ab61a5a4ec40c4f`). Where earlier prose showed a generic `enqueue({ kind, ... })` signature, this section supersedes it.

### Implemented foundation APIs (verified)

- `new MutationPipeline({ store, maxBatchSize = 64, strictByDefault = false })`
  - `pipeline.ready: Promise<void>` resolves once sequence watermarks and existing `opJournal` rows are loaded and validated, before replay finishes. `await pipeline.init()` also works.
  - **Pre-ready synchronous enqueue rule:** `enqueueWrites` before `await pipeline.ready` throws a clear error naming `await pipeline.ready`. Once `ready` resolves, synchronous `enqueueWrites` during replay allocates sequence numbers above all existing/pending journal rows and executes after replay. Startup handlers must either await `ready`/`init()` first or hold on a readiness promise.
  - `enqueueWrites(writes, { strict = false } = {}) -> { seq, durable, materialized }` is synchronous and accepts only precomputed `write-set` records `{ store, key, op: 'put'|'delete', value? }`. It does not execute `kind: 'command'` rows in the generic pipeline; cold domain operations are resolved by `LogicalRepository` (read base after `materializePending`) into precomputed write sets before calling `enqueueWrites`.
  - `materializePending(): Promise<void>` waits until all operations enqueued before the call have materialized and their `opJournal` rows deleted, or rejects on terminal failure.
  - `getPendingCount()`, `getHealth()`, `close()`.
  - Caller write sets may not target `opJournal` or `meta` sequence keys, and `nodes` puts require positive safe-integer labels.
- `LogicalStore` provides `open()`, `close()`, `read(store, key)`, `readAll(store)`, `getByIndex(store, index, key)` (single match), `getAllByIndex(store, index, key)` (all matches), `queryContainerPage(containerId, options)`, and `runTransaction(storeNames, mode, scopeFn, { durability = 'default' })`.
- **Avoid `tx.get` inside precomputed write-set code:** production `tx.get` returns a raw `IDBRequest`, while `MemoryLogicalDriver` returns synchronous cloned values. Domain reducer code must read base/outbox/counter state through `store.read` / `store.getAllByIndex` **before** opening or calling `enqueueWrites`, never depend on `tx.get` return values inside materialization.
- Init/journal failures are terminal for that pipeline instance; a fresh pipeline instance created by a fresh repository/session lifecycle replays retained journal rows.

### Repository hot/cold write convention

- `LogicalRepository` owns an in-memory hot cache (bounded by configured node count) and small live maps. Write methods are `async` and return `Promise<MutationReceipt<T>>` where `MutationReceipt = { seq, value, durable, materialized }` (some may complete planning without awaiting IDB if all base values are cached, so callers can always `await` the returned promise safely).
- Inside each write method, repository reads any uncached base/outbox/counter state before calling `pipeline.enqueueWrites`, then calls `enqueueWrites` synchronously after ensuring `await pipeline.ready` once at repository `init()`. It returns `{ seq, value, durable: r.durable, materialized: r.materialized }` immediately after planning.
- Reducer applies the hot in-memory cache update before returning and emits domain deltas with `durabilityState: 'pending-journal'`. If `durable` rejects, callers doing destructive operations abort them; repository exposes a reconciliation method to reload cache from committed IDB and requeue/replay durable state.
- Mount/unmount operations update `liveLinks` and `lastPersistedUrl`/`lastPersistedTitle` markers in write sets so markers advance only when the corresponding node values materialize. Because write sets apply `nodes` and `liveLinks` in the same transaction, markers and node content stay consistent.

### Exact `ShadowDomainPort` implemented by `LogicalRepository` and consumed by `BookmarkShadowCoordinator`

`BookmarkShadowCoordinator` constructor:

```javascript
new BookmarkShadowCoordinator({ gateway, domain, settings, timers = globalThis })
// settings: initial bookmarkShadow settings object; coordinator exposes setSettings(partial) and getSettings()
// timers: optional injected { setTimeout, clearTimeout } for deterministic scheduling tests
```

`domain` is a `ShadowDomainPort` with these exact async methods:

1. Materialization and reads:
   - `materializePending(): Promise<void>`
   - `getNode(logicalId): Promise<NodeRecord | null>`
   - `getNodesByIds(logicalIds): Promise<NodeRecord[]>` (bounded to at most 500 per call; coordinator batches larger sets)
   - `getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}): Promise<Page>`
   - `getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()): Promise<NodeRecord | null>`
   - `getLiveLinksForLogical(logicalId): Promise<LiveLink[]>`
2. Normal local domain writes (may write outbox flags; return receipt after planning, coordinator awaits `receipt.materialized` when it needs materialized outbox state):
   - `createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' }) -> Promise<MutationReceipt<NodeRecord>>`
   - `createGroup({ sessionId, containerId, name, color, anchorLogicalId = null, relation = 'after' }) -> Promise<MutationReceipt<NodeRecord>>`
   - `moveNodes(logicalIds, targetContainerId, position) -> Promise<MutationReceipt<void>>`
   - `updateTabMetadata(logicalId, { url, title, favIconUrl }) -> Promise<MutationReceipt<NodeRecord | null>>`
   - `updateGroupMeta(logicalId, { name, color }) -> Promise<MutationReceipt<NodeRecord | null>>`
   - `deleteNodes(logicalIds, options = {}) -> Promise<MutationReceipt<Array<{ logicalId, bookmarkId }>>>`
3. External-import writes (must NOT create `dirtyContent`/`dirtyPosition`/`dirtyGroupMeta` outbox flags; preserve unrelated existing outbox dirty flags on the same logicalId; resolve after `materialized`):
   - `applyExternalTabMetadata(logicalId, { title, url }): Promise<void>` (increments node revision)
   - `applyExternalGroupMetadata(logicalId, { name, color }): Promise<void>` (increments node revision)
   - `applyExternalMove(logicalId, targetContainerId, { anchorLogicalId = null, relation = 'after' }): Promise<void>` (increments node revision, updates sessionId when target belongs to another session, no child outbox on group moves)
   - `applyExternalContainerOrder(containerId, orderedLogicalIds): Promise<void>` (assigns fresh spaced labels matching the supplied order without domain revision or outbox changes; preserves any omitted container items at the end in their prior relative order)
   - `importExternalTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' }): Promise<NodeRecord>` (creates logical node without outbox row)
4. Administrative initial import (used only by initial recovery, legacy migration, and confirmed explicit restore—never ordinary operations):
   - `importBookmarkPlan(plan): Promise<{ sessionId: string, nodeCount: number }>` where `plan` is the exact `{ sessionPlan, groupNodes, tabNodes, links }` shape returned by `buildSessionImportPlan` in `src/core/bookmark-importer.js`. It writes `sessions` and `nodes` records directly in bounded `store.runTransaction` batches (default 200 records per batch), computes counters exactly from the plan, does not create `exportOutbox` rows, and first removes any partial prior IDB session with that same `sessionId` so interrupted imports are safely restartable. It does not write `shadowLinks` or `shadowContainers` (the importer/coordinator owns those shadow tables).

Bookmark shadow coordinator and importer own `shadowLinks`, `shadowContainers`, `exportOutbox` lifecycle (via domain writes or coordinator outbox reconciliation), and `shadowConflicts`. For direct shadow table updates coordinator/importer may use an injected `shadowStore` (defaults to `domain.store` when exposed by repository); they never write `nodes` or `liveLinks` directly.

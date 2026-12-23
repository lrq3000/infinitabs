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
unmountPending?: boolean             transient state, cleared or reconciled on startup
updatedAt: number
```

Indexes:

- Non-unique `byLogicalId` on `logicalId` (primary association lookup).
- Non-unique `byWindowId` on `windowId` (current-window live links and startup reconciliation).
- Non-unique `bySessionId` on `sessionId` (session-scoped live-only queries).

Do not index by URL. On startup, matching uses the small live association table and native live tabs, not all saved nodes.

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

Create `LogicalRepository` as the only domain writer for logical records. Background listeners, MRU, and session services call it; they do not write `nodes` directly. Every mutation method returns a result after the IndexedDB transaction commits and then emits domain events for live/sidebar consumers.

Key invariants:

1. `logicalId` never changes. Moving or grouping updates `containerId` and `label` only.
2. Order relabeling never changes `revision` and never creates outbox entries.
3. Content changes (`title`, `url`), group metadata changes, and semantic position changes increment `revision` and update outbox flags in the same transaction.
4. Live link changes update `liveLinks` and emit live-state events, but do not change `revision` for bookmark purposes (they can update a separate `liveStateVersion` if useful; do not reuse logical content revision for bookmark export).
5. All events emitted to the sidebar after a commit carry `logicalId` and the new `revision`. Consumers ignore stale events with `event.revision < knownRevision` for that node (equality is idempotent).
6. No repository hot-path method scans an entire container to find an item by ID. Use primary key `get(logicalId)`. Neighbor lookup uses `byContainerLabel` with `IDBKeyRange` and a cursor.
7. Each native `nativeTabId` appears in at most one `liveLinks` row. Attaching a native tab already linked to logical A to logical B updates that row to B in one transaction and emits live-state deltas for both A and B so A’s live indicator is cleared.
8. A logical node’s `sessionId` always equals its owning container’s session. Moving across sessions updates moved nodes’ `sessionId` and counters (and for a moved group, updates descendant `sessionId` values in bounded batches). When a group moves as a container, only the group node’s `containerId` and bookmark position change; its children stay in that group container, so update their `sessionId` as an internal field update **without** `dirtyPosition` outbox entries or bookmark child moves. A group node must never be moved into its own `logicalId` or into one of its descendant group containers; reject that move before writing.
9. `setLastActiveLogical` verifies the target node exists and belongs to `sessionId` before writing.
10. `deleteNodes` defaults to `childrenBehavior: 'preserve-in-parent'`: deleting a group node preserves its child logical nodes by moving them to the deleted group’s parent container at the group’s position before removing the group node. It never silently deletes all children of a group. Actual descendant deletion is a separate explicitly named confirmed operation (`deleteGroupIncludingChildren`), not an accidental option default.

Required public methods (exact signatures for implementation):

```javascript
class LogicalRepository {
  async init(): Promise<void>
  async createSession({ name }): Promise<SessionRecord>
  async listSessions(): Promise<Array<{ sessionId, name, lastActiveLogicalId, logicalTabCount }>>
  async getSession(sessionId): Promise<SessionRecord | null>
  async updateSessionMeta(sessionId, patch): Promise<SessionRecord>
  async getNode(logicalId): Promise<NodeRecord | null>
  async createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' }): Promise<NodeRecord>
  async createGroup({ sessionId, containerId, name, color, anchorLogicalId = null, relation = 'after' }): Promise<NodeRecord>
  async moveNodes(logicalIds, targetContainerId, position): Promise<void>
  // position = { anchorLogicalId, relation: 'before'|'after' } or { endOfContainer: true }
  async updateTabMetadata(logicalId, { url, title, favIconUrl = undefined }): Promise<NodeRecord | null>
  async updateGroupMeta(logicalId, { name, color }): Promise<NodeRecord | null>
  async attachLive(nativeTabSnapshot, logicalId): Promise<void>
  async detachLive(nativeTabId, { expectedLogicalId = null } = {}): Promise<string | null>
  async replaceLiveLinks(links): Promise<void>
  async getLiveLinksForWindow(windowId): Promise<LiveLink[]>
  async getLiveLinksForLogical(logicalId): Promise<LiveLink[]>
  async getLiveLogicalIdsForSession(sessionId): Promise<Set<string>>
  async getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}): Promise<Page>
  async getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()): Promise<NodeRecord | null>
  // direction 'next' or 'prev'; uses byContainerLabel cursor range with exclusive bounds and skips excluded IDs
  async getFirstContainerItem(containerId): Promise<NodeRecord | null>
  async setLastActiveLogical(sessionId, logicalId): Promise<void>
  async deleteNodes(logicalIds, { childrenBehavior = 'preserve-in-parent' } = {}): Promise<Array<{ logicalId, bookmarkId }>>
  async deleteGroupIncludingChildren(logicalGroupId): Promise<void> // explicit confirmed operation only
}
```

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
  - Re-read current native tab facts (`chrome.tabs.get`) before committing.
  - Match pending mount token by window and logical intent. If matched, attach to that logicalId in one strict transaction and move to the intended group if required. Do not create a new logical record.
  - Otherwise resolve placement, persist one new logical node, and attach its liveLink in one strict transaction. If placement position needs an anchor label, perform label computation within the repository transaction. Outbox records the new logical node, but no bookmark API is called by this listener.
- `tabs.onUpdated`:
  - Apply metadata to IDB immediately for URL changes; title/favicon updates can be coalesced for a short interval but must be flushed before unmount. Outbox records content dirtiness. Never call bookmark API directly here.
  - Group changes use current native facts (`chrome.tabs.get`) and `LiveTabOwnership` so programmatic moves are not mistaken for external ungroup. Adapt the existing group-removal classifier to repository group containers. Do not reload bookmarks.
- `tabs.onMoved`:
  - Keep early `LiveTabOwnership` filtering and scoped operation serialization. Do not rely on a fixed 50 ms sleep as the only ordering guarantee; re-query current native order inside the operation.
  - Compute target container and anchor through `LivePlacementResolver`, call `repository.moveNodes([logicalId], targetContainerId, position)`. Do not rewrite unrelated records’ positions and do not touch bookmarks synchronously.
- `tabs.onActivated`:
  - Update MRU bounded visit tracking (logicalId) and `session.lastActiveLogicalId` (coalesced small write). Emit `active-changed` delta to sidebar. Do not reload or write bookmarks.

Unmounting (initiated by InfiniTabs) is a durable two-phase operation:

1. Re-read live native tabs to capture latest `url` and `title`. Commit metadata and unmount-pending state into IndexedDB using a strict transaction. `liveLinks` may remain until native closure is confirmed. Do not enqueue bookmark-only writes that could block or fail this step.
2. Call `chrome.tabs.remove` for the confirmed native IDs. Only after native closure is observed or confirmed, remove corresponding `liveLinks` and emit live-state deltas. Logical records remain. If closure fails or tabs still exist, keep their live links and report the failure rather than lying that they unmounted.

Unexpected native tab close (`tabs.onRemoved` not owned by an explicit logical delete):

- Detach `nativeTabId` from `liveLinks` and update last-known metadata in a small transaction. Keep the logical record and its bookmark mapping. Emit live-state delta only.

Explicit `deleteNodes`:

- Persist MRU recovery information first (bounded recovery store keyed by logical identity or recovery ID).
- In one IDB transaction, collect mapped `bookmarkId`s for tombstones, remove `nodes` (and group containers/children according to explicit semantics), remove `liveLinks`, and write `operation: 'delete'` outbox records with base tombstone data. Emit deltas after commit.
- If deleting logical tabs that have live attachments is requested, close the native attachments after durable IDB deletion/tombstone commit. Bookmark removal happens later in the bookmark shadow flush.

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

`BookmarkShadowCoordinator` owns one serial queue. It reads outbox rows with `seq <= startMaxSeq` using `bySeq`. New outbox writes during export receive larger `seq` values and are not deleted by this batch.

For each dirty session and affected container:

1. Group outbox entries into session container work. Resolve group folders before tab bookmarks so new tab moves into groups always have a parent bookmark folder. Deletion order is the reverse for structural safety: for group deletion with preserved children, move every surviving child bookmark out of the group folder to its new parent bookmark folder and verify its `parentId` before removing the group folder. Never call `bookmarks.remove(folderId)` on a group folder that still has children unless `deleteGroupIncludingChildren` was explicitly confirmed; in normal `deleteNodes` behavior, if `getChildren(folderId)` is non-empty after planned moves, skip folder removal and record a recoverable conflict instead of recursively deleting bookmark children.
2. For each affected `shadowContainers` entry, if its `bookmarkContainerId` is missing in Chrome, handle missing-folder policy (default: recreate the shadow folder for that session/container and mark its children for re-linking; for an entire session folder externally deleted, set `status: 'missing-folder'` and require explicit confirmation or scheduled restore according to a safe prompt rather than silently rebuilding a huge tree without warning). For normal operation, all folders exist and are reused.
3. Read current bookmark children of only the affected container via `chrome.bookmarks.getChildren(bookmarkContainerId)` (O(k) browser response and JS array), not `getSubTree` of the session tree.
4. Build current bookmark ID order and map known bookmark IDs through `shadowLinks` to logical IDs. External unlinked bookmarks inside the container are handled first according to manual-add policy:
   - If `importManualBookmarksInManagedFolders` is true and they are ordinary URL bookmarks inside a managed session/group container, import them into IndexedDB as new logical nodes with new UUIDs, current label position, and new `shadowLinks` base entries. Do not write them back.
   - If false, leave them untouched and exclude them from managed moves/removals.
5. Merge order for dirty positions:
   - `localPositionDirtyIds` = logical IDs with pending outbox `dirtyPosition` or never-mapped new items.
   - `mergedIds` = linked current bookmark order as logical IDs (plus manually imported new items if enabled), with local outbox `delete` items removed only when their deletion is approved by conflict policy.
   - For each `logicalId` in `localPositionDirtyIds` in its current IndexedDB relative order: remove it from a temporary doubly linked list built from `mergedIds` and insert it immediately after its nearest preceding logical item that is present in `mergedIds`, or immediately before its nearest following item present, or append if no anchor. Use a `Map<logicalId, ListNode>` so removal and insertion are O(1); building and converting back is O(k), total merge O(k + K).
   - Persist the resulting merged order to IndexedDB by assigning fresh spaced labels in order (without changing domain revision or adding new outbox entries), preserving IDs, metadata, and live links. This makes IndexedDB converge to the merged order while local dirty positions are preserved.
6. Compute bookmark content operations:
   - For `operation: 'upsert'` with `dirtyContent`, compare current node title/URL to the actual bookmark node fetched from `getChildren` results. Call `bookmarks.update(bookmarkId, { title, url })` only when different. This updates in place and preserves bookmark ID and Chrome Sync bookmark identity.
   - For `operation: 'delete'`, check current bookmark existence and compare to outbox tombstone/base. If bookmark still matches base and policy permits deletion, call `bookmarks.remove`. If externally modified, leave the bookmark, detach/update the shadow link according to conflict record, and never delete external edits.
7. Compute minimal position moves with LIS (longest increasing subsequence):
   - Create current and desired arrays of bookmark IDs from `mergedIds` after planned creates/deletes. Filter to bookmark IDs that exist or will be created.
   - Compute an LIS of current items by their index in the desired sequence. Items in the LIS already have a correct relative order and do not need moving.
   - Move only non-LIS items (and place newly created items at their desired positions). Maintain `workingIds` and a `Map<bookmarkId, index>` locally so each `bookmarks.move` destination is computed from current in-memory working order rather than repeated `bookmarks.get`.
   - Respect Chromium bookmark `move()` pre-removal destination index semantics: if moving within the same parent and oldIndex < requested destination index, subtract one. Reuse repository-documented Chromium verification; never use native tab final-index semantics here.
   - Apply each `bookmarks.move` and update `workingIds` and its index map after each call (or only in affected index range). For newly created bookmarks, create them at the target index in working order and register the returned `bookmarkId` immediately in `shadowLinks` with `lastExportedRevision` set appropriately after confirmation.
8. Creation recovery: because Chrome assigns bookmark IDs on create, persist the returned bookmark ID to `shadowLinks` and outbox mapping immediately after each create acknowledgment. If the worker dies after a create executed but before mapping commit, recovery before retry looks for an unclaimed bookmark in the intended parent matching pending URL/title and recent context; if unique, claim it rather than creating a duplicate. Never delete an unclaimed bookmark based on guesswork. Rare unresolved duplicate shadow bookmarks are reported in shadow health, not used to justify wiping the folder.
9. After a bounded slice (`batchSize` bookmark write calls) yield (`setTimeout(resolve, 0)`) so the browser stays responsive. Track `lastExportedRevision` only for revisions actually written.
10. In a final IndexedDB transaction for the completed slice:
    - Re-read outbox rows by logicalId and delete only rows whose `seq` is still the same `seq` that was processed. A newer edit has a higher `seq` and survives.
    - Update `shadowLinks` `baseTitle`, `baseUrl`, `baseParentBookmarkId`, and `lastExportedRevision` for items whose current logical revision was written.
    - Recompute `baseOrderHash` from current bookmark child IDs for touched containers (read current `getChildren` once per touched container after the batch) and update `shadowContainers.updatedAt`.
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

The sidebar must not receive a full N-item session after each operation. Background repository emits domain events after IDB commit; `SessionEventBridge` maps them to messages for the window(s) bound to that `sessionId`.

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
  - Commit latest URL/title metadata to `nodes` in a **strict IndexedDB transaction** and update `liveLinks`. Do not wait on `bookmarks.update` or `BookmarkUpdate.flush()`.
  - Then close native tabs. Bookmark shadow export can run later. This preserves the safety property while removing bookmark serialization from the critical unmount path.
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
| Unmount live tab | O(log N) strict metadata/link transaction + native close | Bounded | Later outbox may carry metadata only, not position |
| Native `tabs.onCreated` | O(M) live placement + O(log N) node write | Bounded | Later one create at next export |
| Native `tabs.onMoved` | O(M) live placement + O(log N) moved-node update | Bounded | Later moves only net moved items |
| Metadata update | O(log N) record write | Bounded | Later coalesced `update` in place |
| Move group container | O(log N) group node update | Bounded | Later one folder `move`, children untouched |
| Relabel order maintenance | Occasional local block relabel; no semantic export dirtying | Block size bounded | Zero bookmark operations |
| Worker wake within browser session | O(M + G_live) live-link reads | O(M) | None |
| Full browser restart live reconciliation | Bounded by M native/live-association sets | O(M) | None |
| Sidebar page fetch | O(log N + S) | O(S) loaded items | None |
| Shadow export | Outbox coalescing O(D), container merge and bookmark diff O(k log k) per affected container | Outbox O(dirty items), no N mirror | Targeted creates/updates/moves only; Chromium full-model serialization remains, but infrequent |
| Restore from bookmarks | O(N_session) once | Per import batch | Reads chosen bookmark session subtree |

A caveat remains and must be documented in tests/reports: no pure WebExtension can prevent Chromium from serializing its bookmark file during bookmark shadow exports. The redesign removes that serialization from hot-path latency and reduces its frequency. It does not eliminate the browser-level cost when the user explicitly chooses frequent shadow exports. At extreme bookmark counts, users can disable shadow.

### 15. Required failure semantics

- **Before unmounting native tabs:** logical state is durably committed in IndexedDB. If anything fails, native tabs stay open or failure is reported with actual surviving tabs; logical records are not lost.
- **If worker is killed during IDB transaction:** IndexedDB aborts uncommitted transaction; outbox and node update roll back together. On retry, event or reconciliation re-reads current facts.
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
| `src/core/logical-store.js` | Schema version, object store/index creation, low-level transactions over `nodes`, `sessions`, `liveLinks`, `nativeGroupLinks`, `shadowLinks`, `shadowContainers`, `exportOutbox`, `bookmarkInbox`, `shadowConflicts`, and `meta`. Accepts `{ databaseName, idbFactory }`. |
| `src/core/logical-repository.js` | Domain methods in Section 7, label relabel integration, counters, outbox coalescing in the same transaction, and domain event emitter. |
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
| `test/core/logical-repository.test.mjs` | Repository CRUD, labels, counters, live links, transaction/outbox atomicity, disabled shadow behavior. |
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
- [ ] **Step 4: Test strict transactions** by throwing inside a transaction that writes both a `nodes` row and an `exportOutbox` row, verifying neither row exists after abort.
- [ ] **Step 5: Run** `python test/verify_indexeddb_core.py --artifacts-dir <temp dir>` with bundled Chromium and commit `feat: add IndexedDB logical store schema`.

### Task 4: `LogicalRepository`, counters, outbox coalescing, and domain events

**Files:**
- Create: `src/core/logical-repository.js`
- Test: `test/core/logical-repository.test.mjs`

**Interfaces:** Section 7 exact methods plus `onDomainEvent(listener)` returning an unsubscribe function. Outbox coalescing remains active in IndexedDB whether Smart Bookmark Shadow is enabled or disabled.

- [ ] **Step 1: Write failing tests** for stable logicalId across moves/grouping, `revision` increments only on semantic changes, relabel producing zero outbox rows, create+delete of unexported node producing zero outbox rows, repeated move collapsing to one `exportOutbox` row, group parent counters, one nativeTabId moving from logical A to B clearing A’s link, cross-session move updating `sessionId`, cross-session group move updating descendant `sessionId` without child outbox rows, rejection of moving a group into its own descendant, group delete preserving children by default, and live link many-to-one behavior.
- [ ] **Step 2: Test page and neighbor queries** with 20,000 preloaded nodes in the in-memory driver, instrumenting driver reads; assert `getAdjacentInContainer` and `getContainerPage` read no full container and no more than `limit + 1` cursor rows for a page.
- [ ] **Step 3: Implement** repository methods and outbox writes in the same transactions. All domain events fire only after commit.
- [ ] **Step 4: Run** `node --test test/core/logical-repository.test.mjs` and commit `feat: add logical repository and coalesced outbox`.

### Task 5: Native placement resolver and live tab synchronizer

**Files:**
- Create: `src/core/live-placement.js`
- Create: `src/core/live-tab-sync.js`
- Test: `test/core/live-placement.test.mjs`

**Interfaces:**
- `resolveNativePlacement({ nativeTab, windowTabs, sessionId, targetContainerId, getNode, getGroupNode, liveByNativeTabId })` returning `{ containerId, anchorLogicalId, relation }`.
- `LiveTabSync` class accepting `{ chrome, repository, ownership, sessionService, eventBridge, mru }` with `start()`, `stop()`, `attachNativeTab`, `detachNativeTab`, `unmountLogicalIds(logicalIds)`, `focusOrMountLogicalTab(windowId, logicalId)`, and `syncWindowNativeFacts(windowId)`.

- [ ] **Step 1: Write placement tests** for every rule and example in Section 8, including saved-only prefix and suffix cases, root/group boundaries, missing anchor fallback, and native duplicate URLs mapping by native tab ID.
- [ ] **Step 2: Write sync tests** with stateful native mocks showing unmount persists strict metadata before `chrome.tabs.remove`, unexpected close keeps logical records, mount uses pending token and creates no second logical node, metadata updates do not call bookmark APIs, and programmatic native moves do not feed back into logical moves.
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

- [ ] **Step 1: Write failing tests** for in-place URL update with unchanged bookmark ID, outbox create+move+delete coalescing, partial failure retaining remaining outbox, new edit during export surviving conditional outbox deletion, and bounded batch yielding.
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

**Interfaces:** `SessionService` methods `createSession`, `bindWindowToSession`, `switchSession`, `renameSession`, `saveTabsBeforeUnloading`, `getWorkspaceSnapshot`, `restoreWorkspace`, and `isWorkspaceTrivial`. `saveTabsBeforeUnloading` returns after strict IDB commit, never bookmark flush.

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
- [ ] **Step 4: Fault injection in Chromium** for worker termination during metadata outbox transaction, worker termination after bookmark create before mapping, partial bookmark move failure, external reorder during export, and extension reload with live tabs. Assert recovery with no lost logical IDs and no uncontrolled bookmark loops.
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
6. **Strict unmount skipped when metadata is already equal to logical record but not yet persisted** → close before durable write. Owner: Task 5 unmount test with a failing first transaction attempt and verifying native tabs are not removed until a later commit succeeds.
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
- Live unmount commits strict IndexedDB state before closing native tabs. Worker/browser restart recovers live associations using only the small live set rather than scanning N logical nodes.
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

> Read `docs/infinitabs-core-redesign-handoff.md` completely and read `AGENTS.md`. Work in a fresh worktree from current `main`, never in the root or another agent’s worktree, and preserve user changes. Implement the plan in Tasks 1–16 using TDD, small reviewable PRs, independent review, and exact-head verification. IndexedDB is the primary logical store with persistent order labels and an ordered index—not a linked list and never a regenerated `logicalId` model. Every session is mirrored by Smart Bookmark Shadow by default; global disable must result in zero bookmark calls while IndexedDB and MRU continue to work. Keep `logicalId` UUID-based and `bookmarkId` only in shadow links. Do not reduce the design back to periodic session reload or delete-and-recreate bookmark folders. Do not resume unrelated backlog PRs until the user re-prioritizes them.

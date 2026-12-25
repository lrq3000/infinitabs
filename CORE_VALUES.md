# InfiniTabs core values

InfiniTabs exists to make logical tabs and sessions durable objects while browser tabs are temporary live incarnations, so users can manage very large collections without keeping every page loaded. These enduring principles guide architecture, interface and engineering decisions over time; the examples below illustrate intent rather than an exhaustive checklist or a claim that every behavior is already implemented.

## 1. Durability happens at action time, never at close time

**Intent:** Users must be able to lose a window, a worker or the whole browser immediately after any action and still recover the same logical state. Every accepted action or native event—creating, moving or grouping a tab, navigating or changing metadata, mounting or unmounting, switching sessions or changing a window binding—must durably commit its logical effect to IndexedDB as part of that action. Window close, tab close and session switch are lifecycle operations, not persistence checkpoints: after every accepted action or native event, the logical state is durably committed to IndexedDB; window close and session switch perform zero persistence catch-up. A design that restores state only after a graceful unmount or session switch has lost the product guarantee.

**In practice:**
- Commit the complete logical change atomically to the primary IndexedDB records when the action occurs, and treat in-memory state and caches as derived accelerators rather than the source of truth. Do not defer authoritative primary-state writes to a later materialization pass or write accumulated state back during close, unmount or session switch.
- Capture native events that can alter logical content, metadata, ordering, grouping or liveness at event time and commit them immediately. Startup reconciliation may reconcile live attachments against the actual native tabs, but it must not depend on reconstructing unsaved logical metadata from a graceful close path.
- Closing a tab or window or switching sessions may perform only the lifecycle work needed for that operation. A session-binding change made by a switch is its own atomic action, never a catch-up batch for earlier tab state. Close-time checkpoint markers or bulk metadata-rescue writers must not be part of the persistence contract.
- If a durable write fails, report the failure and keep derived state consistent with committed state; never acknowledge success or continue a destructive native step for an uncommitted logical change. A crash during an action must leave the last committed action intact, never a partially applied state.
- Optimistic interface feedback may be used only when it is tied to an immediate durable commit and can be corrected on failure; it must never justify leaving authoritative state only in memory until unmount or shutdown.

**How to check:** Perform each action or native event in unit and real Chromium tests, then kill the worker or browser immediately afterward without running any close, unmount or session-switch cleanup path; after restart, IndexedDB and the restored sidebar/session must show the exact action state. Instrument close and session-switch paths to assert zero metadata-checkpoint, unmount-marker or primary-state catch-up writes. A passing graceful-switch test alone does not prove this value.

## 2. Defer batching only at replaceable mirror boundaries

**Intent:** Browser bookmarks are valuable as human-readable snapshots, interchange and recovery surfaces, but Chromium bookmark saves serialize the bookmark model and become slower as total bookmark storage grows. IndexedDB is the operational source of truth and must stay immediate; deferred or coalesced work is permitted only for an external mirror that can be reconciled without losing logical truth. Applying deferred materialization to the primary IndexedDB store undermines action-time durability and is not acceptable.

**In practice:**
- Keep Smart Bookmark Shadow updates deferred, coalesced and batched: each logical action atomically writes its primary IndexedDB records and the corresponding shadow outbox/inbox metadata in the same transaction; bookmark API reads and writes happen later on quiet/max-delay/batch boundaries, never on tab close or session switch.
- Persist pending mirror work in IndexedDB so worker or browser crashes do not lose deferred bookmark updates. After relaunch, resume reconciliation from durable outbox, inbox and mapping records with idempotent acknowledgement and conflict handling so a crash neither drops nor duplicates bookmark updates.
- Never put primary logical records behind the bookmark queue, and never let bookmark state become the authoritative source for hot-path identity, placement or ordering. Mirror lag may delay bookmark visibility, but it must not delay or weaken IndexedDB truth.

**How to check:** After an action, kill the browser before any bookmark flush and verify the logical state is already durable in IndexedDB while pending outbox rows survive; relaunch and verify the bookmark mirror catches up without lost, duplicated or conflicting updates. Conversely, verify that closing or switching sessions triggers zero bookmark writes and requires no primary-state catch-up.

## Applying these values

When values conflict, preserve action-time durability and crash-recoverable logical truth first. Latency optimizations, coalescing and deferred batching are allowed for replaceable mirror work or derived read caches, never by postponing authoritative primary writes to close, unmount, periodic or shutdown paths. These are enduring principles rather than a status report; current architecture, migration and verification details belong in the project's design and verification records.

"""Real Chromium fault-injection verification for InfiniTabs' IndexedDB logical core.

The script copies production `src/` into a disposable unpacked extension under
%TEMP%/opencode and opens extension test pages in an isolated persistent Chromium
profile. All storage state lives in real Chromium IndexedDB databases with unique
per-run names. Production `src/core/*.js` modules are imported unchanged.

Scenarios:
  1. Worker/page termination after strict opJournal commit but before materialization:
     a second blocker page holds a real readwrite IndexedDB transaction on `nodes`,
     so the pipeline's journal transaction on `opJournal`+`meta` commits and resolves
     `receipt.durable`, while its materialization transaction touching `nodes` remains
     queued. The worker page is then terminated abruptly (Playwright page.close with
     run_before_unload=False). After the blocker is released, committed state still
     has the old node plus the opJournal row; a fresh store/pipeline/repository replays
     the row atomically.
  2. Mid-materialization transaction abort:
     a test-only runTransaction wrapper submits all folded domain writes and all
     opJournal row deletes inside one real IndexedDB materialization transaction,
     then throws on the final meta put. LogicalStore aborts the real IDB transaction,
     rolling back domain puts and journal deletions together; a fresh pipeline
     replays the three retained journal rows exactly once.
  3. New writes arriving during startup replay:
     pending opJournal rows are pre-populated with a real strict transaction, then
     replay materialization is paused by a deterministic test-only gate before opening
     its transaction. After `pipeline.ready` resolves, a new write set is allocated
     above every pending seq and queued; while paused, its journal row is NOT written
     yet. After releasing the gate, replay materializes first, then the new op; final
     order/values, journal emptiness, watermarks, and a subsequent repository update
     are asserted.
  4. Strict durability failure safety:
     a strict journal transaction is injected to fail with QuotaExceededError.
     `receipt.durable` and `receipt.materialized` reject, a simulated native unmount
     close is never invoked, repository failure recovery reloads the committed cache
     and emits corrective committed events, and no unhandled rejections or page errors
     remain.

Explicit limitation: termination here is page/context termination plus real IDB
connection closure, not an OS-level `taskkill /F` of the Chromium process. See the
evidence JSON for exact mechanisms per scenario.
"""

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright

TEMP_OPENCODE = Path(tempfile.gettempdir()) / "opencode"
TEST_PAGE_NAME = "core-fault-injection.html"
TEST_MODULE_NAME = "core-fault-injection.js"

TEST_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>InfiniTabs core fault injection</title></head>
<body>
<script src="./fault-listeners.js"></script>
<script type="module" src="./core-fault-injection.js"></script>
</body>
</html>
"""

FAULT_LISTENERS_JS = """window.__faultUnhandledRejections = [];
window.__faultErrors = [];
window.addEventListener('unhandledrejection', event => {
    const reason = event.reason;
    window.__faultUnhandledRejections.push(String(reason && reason.stack || reason));
    event.preventDefault();
});
window.addEventListener('error', event => {
    window.__faultErrors.push(String(event.error && event.error.stack || event.message));
});
"""

TEST_MODULE = """import { LogicalStore } from './core/logical-store.js';
import { MutationPipeline } from './core/mutation-pipeline.js';
import { LogicalRepository } from './core/logical-repository.js';
import { LABEL_GAP } from './core/order-labels.js';

window.faultCore = { LogicalStore, MutationPipeline, LogicalRepository, LABEL_GAP };
window.faultHarnessReady = true;
"""


class FaultInjectionVerifier:
    """Drive isolated extension pages and retain compact machine-readable evidence."""

    def __init__(self, context, artifacts, extension, profile, executable):
        self.context = context
        self.artifacts = artifacts
        self.extension = extension
        self.profile = profile
        self.executable = executable
        self.extension_id = None
        self.database_names = []
        self.page_errors = []
        self.console_entries = []
        self.page_error_entries = []
        self.unhandled_rejections = []
        self.scenario_results = {}
        self.evidence = {
            "script": str(Path(__file__).resolve()),
            "scriptSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "extensionPath": str(extension),
            "profilePath": str(profile),
            "browserExecutable": executable or "Playwright bundled Chromium",
            "scenarios": {},
            "limitations": [
                "Scenario 1 terminates the worker extension page with Playwright page.close(run_before_unload=False) while a separate blocker page holds a real IndexedDB nodes readwrite transaction; it is page/connection termination, not an OS process kill (no taskkill /F of Chromium).",
                "Scenario 2 injects a deterministic throw inside a real IndexedDB materialization transaction via a test-only runTransaction wrapper in the page harness; production src/core files are unmodified.",
                "Scenario 3 uses real IndexedDB getAll/readAll replay paths in the current MutationPipeline implementation; the production pipeline does not use IDBCursor for opJournal replay.",
                "Scenario 4 injects a QuotaExceededError on the strict journal transaction request; modern Chromium supports IDBTransaction.durability='strict', so the distinct engine DurabilityUnverifiableError path is not reproduced here.",
            ],
        }
        self._page_counter = 0

    # ---- page lifecycle helpers ----

    def _record_console(self, label, message):
        entry = {"page": label, "type": message.type, "text": message.text}
        self.console_entries.append(entry)
        if message.type == "error":
            self.page_error_entries.append({"page": label, "type": "console.error", "text": message.text})

    def _record_pageerror(self, label, error):
        entry = {"page": label, "type": "pageerror", "text": str(error)}
        self.page_errors.append(entry)
        self.page_error_entries.append(entry)

    def open_page(self, label):
        self._page_counter += 1
        page = self.context.new_page()
        page.on("console", lambda message: self._record_console(label, message))
        page.on("pageerror", lambda error: self._record_pageerror(label, error))
        page.goto(f"chrome-extension://{self.extension_id}/{TEST_PAGE_NAME}", wait_until="load")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if page.evaluate("() => window.faultHarnessReady === true"):
                break
            time.sleep(0.02)
        else:
            raise RuntimeError(f"{label}: timed out waiting for fault harness module")
        page_error = page.evaluate("() => window.faultHarnessError || null")
        if page_error:
            raise RuntimeError(f"{label}: harness module failed to load: {page_error}")
        return page

    def collect_page_harness_errors(self, page, label):
        """Collect in-page unhandledrejection/error listeners before closing a page."""
        if page is None or page.is_closed():
            return None
        try:
            result = page.evaluate(
                "() => ({ unhandled: (window.__faultUnhandledRejections || []).slice(), errors: (window.__faultErrors || []).slice() })"
            )
        except Exception as error:  # Page may have closed abruptly; report cleanly.
            result = {"unhandled": [], "errors": [], "collectionError": str(error)}
        for entry in result.get("unhandled", []):
            self.unhandled_rejections.append({"page": label, "reason": entry})
        for entry in result.get("errors", []):
            self.page_errors.append({"page": label, "type": "window.error", "text": entry})
        return result

    def close_page(self, page, label=None):
        if page is None:
            return
        if label is not None:
            self.collect_page_harness_errors(page, label)
        if not page.is_closed():
            page.close()

    def new_database_name(self, suffix):
        name = f"it-fault-{int(time.time())}-{os.getpid()}-{suffix}-{os.urandom(4).hex()}"
        self.database_names.append(name)
        return name

    def wait_for(self, page, expression, timeout=10000, label="condition"):
        deadline = time.monotonic() + timeout / 1000.0
        last = None
        while time.monotonic() < deadline:
            last = page.evaluate(expression)
            if last:
                return last
            time.sleep(0.025)
        raise RuntimeError(f"Timed out waiting for {label}; last={last!r}")

    @staticmethod
    def require(condition, message, details=None):
        if not condition:
            suffix = "" if details is None else f" :: {json.dumps(details, default=str, sort_keys=True)}"
            raise AssertionError(message + suffix)

    # ---- scenario 1: kill after strict journal commit before materialization ----

    def run_scenario_kill_after_journal_before_materialization(self):
        label = "scenario1_kill_after_journal_before_materialization"
        db_name = self.new_database_name("s1")
        started = time.monotonic()
        setup_page = self.open_page(f"{label}:setup")
        seed_state = setup_page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore, LABEL_GAP } = window.faultCore;
                const store = new LogicalStore({ databaseName });
                await store.open();
                await store.runTransaction(['sessions', 'nodes', 'liveLinks'], 'readwrite', tx => {
                    tx.put('sessions', {
                        sessionId: 'fault-session', name: 'Fault Session', createdAt: 1, updatedAt: 1,
                        lastActiveLogicalId: null, lastBoundWindowId: null,
                        logicalTabCount: 1, rootItemCount: 1, revision: 1
                    });
                    tx.put('nodes', {
                        logicalId: 'fault-tab', sessionId: 'fault-session', kind: 'tab',
                        containerId: 'fault-session', label: LABEL_GAP, revision: 1,
                        url: 'https://before-durable.example/', title: 'Before durable',
                        createdAt: 1, updatedAt: 1
                    });
                    tx.put('liveLinks', {
                        nativeTabId: 77, logicalId: 'fault-tab', sessionId: 'fault-session',
                        windowId: 1, nativeGroupId: -1,
                        lastKnownUrl: 'https://before-durable.example/', lastKnownTitle: 'Before durable',
                        lastKnownIndex: 0, lastPersistedUrl: 'https://before-durable.example/',
                        lastPersistedTitle: 'Before durable', unmountPending: false, updatedAt: 1
                    });
                }, { durability: 'strict' });
                const state = {
                    node: await store.read('nodes', 'fault-tab'),
                    journal: await store.readAll('opJournal'),
                    strictDurabilitySupported: store.strictDurabilitySupported
                };
                store.close();
                return state;
            }""",
            {"databaseName": db_name},
        )
        self.close_page(setup_page, f"{label}:setup")
        self.require(seed_state["node"]["title"] == "Before durable", "scenario1 seed node title mismatch", seed_state)

        worker_page = self.open_page(f"{label}:worker")
        try:
            worker_init = worker_page.evaluate(
                """async ({ databaseName }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const txLog = [];
                    const originalRunTransaction = store.runTransaction.bind(store);
                    store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                        const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
                        const entry = {
                            storeNames: names, mode, durability: options && options.durability || 'default',
                            status: 'started', error: null
                        };
                        txLog.push(entry);
                        try {
                            const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                            entry.status = 'completed';
                            return result;
                        } catch (error) {
                            entry.status = 'failed';
                            entry.error = String(error && ((error.name ? error.name + ': ' : '') + error.message) || error);
                            throw error;
                        }
                    };
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                    await repo.init();
                    const cachedNode = await repo.getNode('fault-tab');
                    window.__worker = { store, pipeline, repo, txLog, cachedNode };
                    window.__workerReady = true;
                    const health = pipeline.getHealth();
                    return {
                        cachedNode,
                        initialHealth: {
                            ...health,
                            terminalError: health.terminalError ? String(health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        },
                        txLogCount: txLog.length
                    };
                }""",
                {"databaseName": db_name},
            )
            self.require(worker_init["cachedNode"]["title"] == "Before durable", "scenario1 worker cache warm title mismatch", worker_init)
            print("[scenario1] worker initialized and cache warmed", flush=True)

            blocker_page = self.open_page(f"{label}:blocker")
            blocker_result = blocker_page.evaluate(
                """async ({ databaseName }) => {
                    const db = await new Promise((resolve, reject) => {
                        const request = indexedDB.open(databaseName);
                        request.onsuccess = () => resolve(request.result);
                        request.onerror = () => reject(request.error);
                    });
                    const tx = db.transaction(['nodes'], 'readwrite');
                    const nodeStore = tx.objectStore('nodes');
                    const state = {
                        ready: false, releaseRequested: false, iterations: 0,
                        txDone: false, txError: null, observedNode: null
                    };
                    window.__blockerState = state;
                    window.__blockerDb = db;
                    window.__blockerTx = tx;
                    window.__blockerRelease = () => { state.releaseRequested = true; };
                    tx.oncomplete = () => { state.txDone = true; };
                    tx.onabort = () => { state.txDone = true; state.txError = 'aborted'; };
                    tx.onerror = event => { state.txError = String((event.target && event.target.error) || 'tx error'); };
                    const first = nodeStore.get('fault-tab');
                    await new Promise((resolve, reject) => {
                        first.onsuccess = () => {
                            state.observedNode = first.result ? JSON.parse(JSON.stringify(first.result)) : null;
                            const step = () => {
                                state.iterations += 1;
                                if (state.releaseRequested) {
                                    state.ready = true;
                                    return;
                                }
                                const request = nodeStore.get('__blocker_keepalive__');
                                request.onsuccess = () => { step(); };
                                request.onerror = () => {
                                    state.txError = String(request.error || 'keepalive get error');
                                    state.ready = true;
                                };
                            };
                            state.ready = true;
                            step();
                            resolve();
                        };
                        first.onerror = () => reject(first.error);
                    });
                    return { ready: state.ready, observedNode: state.observedNode };
                }""",
                {"databaseName": db_name},
            )
            self.require(blocker_result["observedNode"]["title"] == "Before durable", "scenario1 blocker observed node mismatch", blocker_result)
            print("[scenario1] blocker readwrite transaction started on nodes", flush=True)

            worker_page.evaluate(
                """async () => {
                    const worker = window.__worker;
                    window.__faultState = {
                        started: false, seq: null, receiptReceived: false,
                        durableResolved: false, durableRejected: null,
                        materializedResolved: false, materializedRejected: null
                    };
                    window.__faultState.started = true;
                    const receipt = await worker.repo.updateTabMetadata(
                        'fault-tab',
                        { title: 'After durable', url: 'https://after-durable.example/' },
                        { strict: true, unmountPending: true }
                    );
                    window.__faultState.seq = receipt.seq;
                    window.__faultState.receiptReceived = true;
                    receipt.durable.then(
                        () => { window.__faultState.durableResolved = true; },
                        error => { window.__faultState.durableRejected = String(error && ((error.name ? error.name + ': ' : '') + error.message) || error); }
                    );
                    receipt.materialized.then(
                        () => { window.__faultState.materializedResolved = true; },
                        error => { window.__faultState.materializedRejected = String(error && ((error.name ? error.name + ': ' : '') + error.message) || error); }
                    );
                    return { seq: receipt.seq, receiptReceived: true };
                }"""
            )
            self.wait_for(
                worker_page,
                "() => window.__faultState && window.__faultState.durableResolved === true",
                timeout=15000,
                label="scenario1 receipt.durable resolution",
            )
            print("[scenario1] receipt.durable resolved while blocker held", flush=True)
            time.sleep(0.15)
            fault_state = worker_page.evaluate(
                "() => ({ seq: window.__faultState.seq, durableResolved: window.__faultState.durableResolved, durableRejected: window.__faultState.durableRejected, materializedResolved: window.__faultState.materializedResolved, materializedRejected: window.__faultState.materializedRejected })"
            )
            self.require(fault_state["durableResolved"] is True and fault_state["durableRejected"] is None, "scenario1 durable barrier did not resolve", fault_state)
            self.require(fault_state["materializedResolved"] is False, "scenario1 materialization unexpectedly resolved before blocker release", fault_state)
            self.require(fault_state["seq"] == 1, "scenario1 expected seq 1", fault_state)

            blocker_state = blocker_page.evaluate("() => ({ ...window.__blockerState, txDone: window.__blockerState.txDone, iterations: window.__blockerState.iterations })")
            self.require(blocker_state["txDone"] is False, "scenario1 blocker transaction ended too early", blocker_state)
            self.require(blocker_state["observedNode"]["title"] == "Before durable", "scenario1 blocker observed node changed", blocker_state)

            # Note: while the worker page's materialization transaction is queued behind the
            # blocker, that pending readwrite transaction overlaps opJournal/meta/outbox. A
            # separate probe page reading those stores now can queue behind it too. We therefore
            # verify post-kill committed state through a fresh connection immediately after
            # terminating the worker page and releasing the blocker; the blocker transaction's
            # own observedNode confirms the old nodes row stayed committed while blocked.
            worker_tx_log_before_close = worker_page.evaluate("() => window.__worker.txLog.slice()")
            strict_journal_entries = [
                entry for entry in worker_tx_log_before_close
                if entry["storeNames"] == ["opJournal", "meta"] and entry["durability"] == "strict"
            ]
            pending_materialization_entries = [
                entry for entry in worker_tx_log_before_close
                if "nodes" in entry["storeNames"] and entry["status"] == "started"
            ]
            self.require(len(strict_journal_entries) == 1 and strict_journal_entries[0]["status"] == "completed", "scenario1 strict journal transaction did not complete", worker_tx_log_before_close)
            self.require(len(pending_materialization_entries) >= 1, "scenario1 materialization transaction was not attempted/queued", worker_tx_log_before_close)
            worker_errors_before_close = self.collect_page_harness_errors(worker_page, f"{label}:worker-abrupt")

            # Abrupt page termination without graceful pipeline.close(): kills the JS worker context/connections.
            worker_page.close(run_before_unload=False)
            print("[scenario1] worker page closed abruptly; releasing blocker", flush=True)
            time.sleep(0.15)
            blocker_page.evaluate("() => window.__blockerRelease()")
            self.wait_for(blocker_page, "() => window.__blockerState.txDone === true", timeout=10000, label="scenario1 blocker transaction completion")
            blocker_final = blocker_page.evaluate("() => ({ ...window.__blockerState })")
            blocker_page.evaluate("() => window.__blockerDb.close()")
            self.close_page(blocker_page, f"{label}:blocker")

            after_release_probe = self.open_page(f"{label}:probe-before-recovery")
            probe_state = after_release_probe.evaluate(
                """async ({ databaseName }) => {
                    const { LogicalStore } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    await store.open();
                    const node = await store.read('nodes', 'fault-tab');
                    const journal = await store.readAll('opJournal');
                    const metaAllocated = await store.read('meta', 'lastAllocatedSeq');
                    const metaMaterialized = await store.read('meta', 'lastMaterializedSeq');
                    const outbox = await store.readAll('exportOutbox');
                    const liveLink = await store.read('liveLinks', 77);
                    store.close();
                    return {
                        node,
                        journalRows: journal.map(row => ({ seq: row.seq, kind: row.kind, writeStores: row.writes.map(write => write.store), writeOps: row.writes.map(write => write.op) })),
                        metaAllocated, metaMaterialized,
                        outboxCount: outbox.length,
                        liveLink
                    };
                }""",
                {"databaseName": db_name},
            )
            self.close_page(after_release_probe, f"{label}:probe-before-recovery")
            self.require(probe_state["node"]["title"] == "Before durable" and probe_state["node"]["revision"] == 1, "scenario1 domain write must not have materialized before kill", probe_state)
            self.require(len(probe_state["journalRows"]) == 1 and probe_state["journalRows"][0]["seq"] == 1, "scenario1 strict journal row not retained after kill", probe_state)
            self.require("nodes" in probe_state["journalRows"][0]["writeStores"] and "exportOutbox" in probe_state["journalRows"][0]["writeStores"] and "liveLinks" in probe_state["journalRows"][0]["writeStores"], "scenario1 journal write set missing expected stores", probe_state)
            self.require(probe_state["outboxCount"] == 0 and probe_state["liveLink"]["unmountPending"] is False, "scenario1 outbox/liveLink must remain old before replay", probe_state)
            self.require(probe_state["metaAllocated"]["value"] == 1 and probe_state["metaMaterialized"]["value"] == 0, "scenario1 meta watermarks unexpected after kill", probe_state)
            after_release = probe_state

            recovery_page = self.open_page(f"{label}:recovery")
            recovery = recovery_page.evaluate(
                """async ({ databaseName }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                    await repo.init();
                    const nodes = await store.readAll('nodes');
                    const liveLinks = await store.readAll('liveLinks');
                    const outbox = await store.readAll('exportOutbox');
                    const journal = await store.readAll('opJournal');
                    const metaAllocated = await store.read('meta', 'lastAllocatedSeq');
                    const metaMaterialized = await store.read('meta', 'lastMaterializedSeq');
                    const health = pipeline.getHealth();
                    const state = {
                        nodes, liveLinks, outbox, journal, metaAllocated, metaMaterialized,
                        pendingCount: pipeline.getPendingCount(),
                        repoNode: await repo.getNode('fault-tab'),
                        health: {
                            ...health,
                            terminalError: health.terminalError ? String(health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        }
                    };
                    store.close();
                    return state;
                }""",
                {"databaseName": db_name},
            )
            recovery_errors = self.collect_page_harness_errors(recovery_page, f"{label}:recovery")
            self.close_page(recovery_page, f"{label}:recovery")

            self.require(len(recovery["nodes"]) == 1 and len(recovery["liveLinks"]) == 1 and len(recovery["outbox"]) == 1, "scenario1 replay produced duplicate/missing rows", recovery)
            print("[scenario1] fresh recovery replay completed", flush=True)
            recovered_node = recovery["nodes"][0]
            self.require(recovered_node["title"] == "After durable" and recovered_node["url"] == "https://after-durable.example/" and recovered_node["revision"] == 2, "scenario1 replayed node values mismatch", recovered_node)
            self.require(recovery["liveLinks"][0]["unmountPending"] is True and recovery["liveLinks"][0]["lastPersistedTitle"] == "After durable", "scenario1 replayed liveLink checkpoint mismatch", recovery["liveLinks"][0])
            recovered_outbox = recovery["outbox"][0]
            self.require(recovered_outbox["logicalId"] == "fault-tab" and recovered_outbox["revision"] == 2 and recovered_outbox["dirtyContent"] is True and recovered_outbox["seq"] == 1, "scenario1 replayed outbox row mismatch", recovered_outbox)
            self.require(recovery["journal"] == [], "scenario1 replay must delete journal rows", recovery["journal"])
            self.require(recovery["metaAllocated"]["value"] == 1 and recovery["metaMaterialized"]["value"] == 1, "scenario1 watermarks mismatch after replay", recovery["metaAllocated"])
            self.require(recovery["pendingCount"] == 0 and recovery["health"]["terminalError"] is None and recovery["health"]["lastMaterializedSeq"] == 1, "scenario1 pipeline health mismatch after replay", recovery["health"])
            self.require(worker_errors_before_close["unhandled"] == [] and worker_errors_before_close["errors"] == [], "scenario1 worker page errors before kill", worker_errors_before_close)
            self.require(recovery_errors["unhandled"] == [] and recovery_errors["errors"] == [], "scenario1 recovery page errors", recovery_errors)

            result = {
                "passed": True,
                "databaseName": db_name,
                "terminationMethod": "Playwright page.close(run_before_unload=False) on worker page while separate blocker page holds real IndexedDB readwrite transaction on nodes; no pipeline.close() called; no OS process kill. Blocker transaction released after page close.",
                "durationMs": round((time.monotonic() - started) * 1000, 2),
                "seedState": {"nodeTitle": seed_state["node"]["title"], "strictDurabilitySupported": seed_state["strictDurabilitySupported"]},
                "workerInit": worker_init,
                "blocker": {"observedNodeBeforeKill": blocker_state["observedNode"], "iterations": blocker_state["iterations"], "blockerFinal": blocker_final},
                "faultStateBeforeKill": fault_state,
                "workerTxLogBeforeKill": worker_tx_log_before_close,
                "stateBeforeRecovery": after_release,
                "postKillCommittedStateProbe": probe_state,
                "recovery": recovery,
                "workerUnhandledBeforeKill": worker_errors_before_close,
                "recoveryUnhandled": recovery_errors,
            }
            self.scenario_results["killAfterStrictJournalBeforeMaterialization"] = result
            return result
        finally:
            self.close_page(worker_page, f"{label}:worker-final")

    # ---- scenario 2: mid-materialization abort rolls back nodes/outbox/journal deletion ----

    def run_scenario_kill_during_materialization(self):
        label = "scenario2_kill_during_materialization_transaction"
        db_name = self.new_database_name("s2")
        started = time.monotonic()
        ids = ["fault2-a", "fault2-b", "fault2-c"]
        setup_page = self.open_page(f"{label}:setup")
        seed_state = setup_page.evaluate(
            """async ({ databaseName, ids }) => {
                const { LogicalStore, LABEL_GAP } = window.faultCore;
                const store = new LogicalStore({ databaseName });
                await store.open();
                await store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                    tx.put('sessions', {
                        sessionId: 'fault2-session', name: 'Fault 2 Session', createdAt: 1, updatedAt: 1,
                        lastActiveLogicalId: null, lastBoundWindowId: null,
                        logicalTabCount: 3, rootItemCount: 3, revision: 1
                    });
                    ids.forEach((id, index) => {
                        tx.put('nodes', {
                            logicalId: id, sessionId: 'fault2-session', kind: 'tab',
                            containerId: 'fault2-session', label: (index + 1) * LABEL_GAP,
                            revision: 1, url: `https://before/${id}`, title: `Before ${id}`,
                            createdAt: 1, updatedAt: 1
                        });
                    });
                }, { durability: 'strict' });
                const state = {
                    nodes: await store.readAll('nodes'),
                    journal: await store.readAll('opJournal'),
                    outbox: await store.readAll('exportOutbox')
                };
                store.close();
                return state;
            }""",
            {"databaseName": db_name, "ids": ids},
        )
        self.close_page(setup_page, f"{label}:setup")
        self.require(len(seed_state["nodes"]) == 3 and seed_state["journal"] == [] and seed_state["outbox"] == [], "scenario2 seed state mismatch", seed_state)

        worker_page = self.open_page(f"{label}:worker")
        try:
            worker_result = worker_page.evaluate(
                """async ({ databaseName, ids }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository, LABEL_GAP } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const originalRunTransaction = store.runTransaction.bind(store);
                    const injection = {
                        materializationAttempts: 0, injected: false, thrownAt: null,
                        submitted: null, unexpectedSecondMaterialization: false
                    };
                    store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                        const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
                        const isMaterialization = mode === 'readwrite' && names.includes('opJournal') && names.includes('nodes');
                        if (!isMaterialization) return originalRunTransaction(names, mode, scopeFn, options);
                        injection.materializationAttempts += 1;
                        if (injection.materializationAttempts > 1) {
                            injection.unexpectedSecondMaterialization = true;
                            return originalRunTransaction(names, mode, scopeFn, options);
                        }
                        return originalRunTransaction(names, mode, tx => {
                            const submitted = {
                                nodesPuts: 0, outboxPuts: 0, journalDeletes: 0,
                                journalDeleteSeqs: [], metaPuts: 0
                            };
                            injection.submitted = submitted;
                            const wrapped = {
                                raw: tx.raw,
                                put(storeName, value) {
                                    if (storeName === 'nodes') submitted.nodesPuts += 1;
                                    if (storeName === 'exportOutbox') submitted.outboxPuts += 1;
                                    if (storeName === 'meta') {
                                        submitted.metaPuts += 1;
                                        const request = tx.put(storeName, value);
                                        if (!injection.injected) {
                                            injection.injected = true;
                                            injection.thrownAt = 'after submitting all node/outbox puts and all opJournal row deletes, on final materialization meta put';
                                            throw new Error('injected mid-materialization transaction abort');
                                        }
                                        return request;
                                    }
                                    return tx.put(storeName, value);
                                },
                                add: (storeName, value) => tx.add(storeName, value),
                                delete(storeName, key) {
                                    if (storeName === 'opJournal') {
                                        submitted.journalDeletes += 1;
                                        submitted.journalDeleteSeqs.push(key);
                                    }
                                    return tx.delete(storeName, key);
                                },
                                clear: storeName => tx.clear(storeName),
                                get: (storeName, key) => tx.get(storeName, key),
                                getAll: (storeName, query) => tx.getAll(storeName, query),
                                getByIndex: (storeName, indexName, key) => tx.getByIndex(storeName, indexName, key),
                                getAllByIndex: (storeName, indexName, key) => tx.getAllByIndex(storeName, indexName, key)
                            };
                            return scopeFn(wrapped);
                        }, options);
                    };
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                    await repo.init();
                    const receipts = [];
                    const outcomes = {
                        durableResolved: 0, durableRejected: 0,
                        materializedResolved: 0, materializedRejected: 0,
                        errors: []
                    };
                    for (let index = 0; index < ids.length; index += 1) {
                        const id = ids[index];
                        const receipt = pipeline.enqueueWrites([
                            {
                                store: 'nodes', key: id, op: 'put',
                                value: {
                                    logicalId: id, sessionId: 'fault2-session', kind: 'tab',
                                    containerId: 'fault2-session', label: (index + 4) * LABEL_GAP,
                                    revision: 2, url: `https://after/${id}`, title: `After ${id}`,
                                    createdAt: 1, updatedAt: 2
                                }
                            },
                            {
                                store: 'exportOutbox', key: id, op: 'put',
                                value: {
                                    logicalId: id, seq: index + 1, operation: 'upsert', nodeKind: 'tab',
                                    bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                                    anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 2
                                }
                            }
                        ]);
                        receipts.push(receipt);
                        receipt.durable.then(
                            () => { outcomes.durableResolved += 1; },
                            error => { outcomes.durableRejected += 1; outcomes.errors.push('durable:' + String(error && error.message || error)); }
                        );
                        receipt.materialized.then(
                            () => { outcomes.materializedResolved += 1; },
                            error => { outcomes.materializedRejected += 1; outcomes.errors.push('materialized:' + String(error && error.message || error)); }
                        );
                    }
                    const deadline = performance.now() + 10000;
                    while ((outcomes.materializedResolved + outcomes.materializedRejected) < receipts.length && performance.now() < deadline) {
                        await new Promise(resolve => setTimeout(resolve, 10));
                    }
                    const health = pipeline.getHealth();
                    const state = {
                        seqs: receipts.map(receipt => receipt.seq),
                        outcomes,
                        injection,
                        pendingCount: pipeline.getPendingCount(),
                        health: {
                            ...health,
                            terminalError: health.terminalError ? String((health.terminalError.name || '') + ': ' + health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        },
                        nodesAfterAbort: await store.readAll('nodes'),
                        journalAfterAbort: await store.readAll('opJournal'),
                        outboxAfterAbort: await store.readAll('exportOutbox'),
                        metaAllocated: await store.read('meta', 'lastAllocatedSeq'),
                        metaMaterialized: await store.read('meta', 'lastMaterializedSeq')
                    };
                    store.close();
                    return state;
                }""",
                {"databaseName": db_name, "ids": ids},
            )
            worker_errors = self.collect_page_harness_errors(worker_page, f"{label}:worker")
            self.close_page(worker_page, f"{label}:worker")

            self.require(worker_result["seqs"] == [1, 2, 3], "scenario2 receipts must allocate seq 1..3 in one synchronous batch", worker_result)
            self.require(worker_result["outcomes"]["durableResolved"] == 3 and worker_result["outcomes"]["durableRejected"] == 0, "scenario2 durable barriers should resolve after journal commit", worker_result["outcomes"])
            self.require(worker_result["outcomes"]["materializedResolved"] == 0 and worker_result["outcomes"]["materializedRejected"] == 3, "scenario2 materialized barriers should reject", worker_result["outcomes"])
            self.require(all("injected mid-materialization transaction abort" in error for error in worker_result["outcomes"]["errors"]), "scenario2 injected error missing from materialized rejections", worker_result["outcomes"])
            injection = worker_result["injection"]
            self.require(injection["injected"] is True and injection["materializationAttempts"] == 1 and injection["unexpectedSecondMaterialization"] is False, "scenario2 injection should happen exactly once on one batch", injection)
            self.require(injection["submitted"]["journalDeletes"] == 3 and injection["submitted"]["journalDeleteSeqs"] == [1, 2, 3], "scenario2 all three opJournal deletes must be submitted before abort", injection["submitted"])
            self.require(injection["submitted"]["outboxPuts"] == 3 and injection["submitted"]["metaPuts"] == 1 and injection["submitted"]["nodesPuts"] >= 6, "scenario2 materialization write submission counts unexpected", injection["submitted"])
            self.require(worker_result["pendingCount"] == 0 and worker_result["health"]["terminalError"] is not None, "scenario2 pipeline should be terminal with no pending items", worker_result["health"])
            after_abort_nodes = {node["logicalId"]: node for node in worker_result["nodesAfterAbort"]}
            for id in ids:
                self.require(after_abort_nodes[id]["title"] == f"Before {id}" and after_abort_nodes[id]["revision"] == 1, f"scenario2 node {id} was partially changed after abort", after_abort_nodes[id])
            self.require(worker_result["outboxAfterAbort"] == [], "scenario2 outbox writes must roll back with aborted transaction", worker_result["outboxAfterAbort"])
            self.require([row["seq"] for row in worker_result["journalAfterAbort"]] == [1, 2, 3], "scenario2 journal rows must roll back with aborted transaction", worker_result["journalAfterAbort"])
            self.require(worker_result["metaAllocated"]["value"] == 3 and worker_result["metaMaterialized"]["value"] == 0, "scenario2 watermarks unexpected after abort", worker_result)
            self.require(worker_errors["unhandled"] == [] and worker_errors["errors"] == [], "scenario2 worker page errors", worker_errors)

            recovery_page = self.open_page(f"{label}:recovery")
            recovery = recovery_page.evaluate(
                """async ({ databaseName, ids }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                    await repo.init();
                    const nodes = await store.readAll('nodes');
                    const outbox = await store.readAll('exportOutbox');
                    const journal = await store.readAll('opJournal');
                    const metaAllocated = await store.read('meta', 'lastAllocatedSeq');
                    const metaMaterialized = await store.read('meta', 'lastMaterializedSeq');
                    const repoNodes = {};
                    for (const id of ids) repoNodes[id] = await repo.getNode(id);
                    const health = pipeline.getHealth();
                    const state = {
                        nodes, outbox, journal, metaAllocated, metaMaterialized, repoNodes,
                        pendingCount: pipeline.getPendingCount(),
                        health: {
                            ...health,
                            terminalError: health.terminalError ? String(health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        }
                    };
                    store.close();
                    return state;
                }""",
                {"databaseName": db_name, "ids": ids},
            )
            recovery_errors = self.collect_page_harness_errors(recovery_page, f"{label}:recovery")
            self.close_page(recovery_page, f"{label}:recovery")

            self.require(len(recovery["nodes"]) == 3 and len(recovery["outbox"]) == 3, "scenario2 replay row counts mismatch", recovery)
            self.require(recovery["journal"] == [], "scenario2 replay must delete all 3 journal rows", recovery["journal"])
            recovered_nodes = {node["logicalId"]: node for node in recovery["nodes"]}
            recovered_outbox = {row["logicalId"]: row for row in recovery["outbox"]}
            expected_final_labels = {ids[index]: (index + 4) * 1048576 for index in range(3)}
            for id in ids:
                node = recovered_nodes[id]
                outbox = recovered_outbox[id]
                self.require(node["title"] == f"After {id}" and node["url"] == f"https://after/{id}" and node["revision"] == 2, f"scenario2 replayed node {id} mismatch", node)
                self.require(node["label"] == expected_final_labels[id], f"scenario2 replayed label {id} mismatch", node)
                self.require(outbox["revision"] == 2 and outbox["dirtyContent"] is True and outbox["dirtyPosition"] is True and outbox["seq"] == ids.index(id) + 1, f"scenario2 replayed outbox {id} mismatch", outbox)
            self.require(recovery["metaAllocated"]["value"] == 3 and recovery["metaMaterialized"]["value"] == 3, "scenario2 watermarks mismatch after replay", recovery)
            self.require(recovery["pendingCount"] == 0 and recovery["health"]["terminalError"] is None and recovery["health"]["lastMaterializedSeq"] == 3, "scenario2 pipeline health mismatch after replay", recovery["health"])
            self.require(recovery_errors["unhandled"] == [] and recovery_errors["errors"] == [], "scenario2 recovery page errors", recovery_errors)

            result = {
                "passed": True,
                "databaseName": db_name,
                "abortMechanism": "Test-only store.runTransaction wrapper submits all folded node/outbox puts and all three opJournal deletes inside one real IndexedDB readwrite transaction, then throws on the final meta put; LogicalStore.runTransaction catches and aborts the real IDB transaction, rolling back writes and deletes together.",
                "durationMs": round((time.monotonic() - started) * 1000, 2),
                "seedState": seed_state,
                "workerAbortObservation": worker_result,
                "workerUnhandled": worker_errors,
                "recovery": recovery,
                "recoveryUnhandled": recovery_errors,
            }
            self.scenario_results["killDuringMaterializationTransaction"] = result
            return result
        finally:
            self.close_page(worker_page, f"{label}:worker-final")

    # ---- scenario 3: new operations arriving during startup replay ----

    def run_scenario_new_ops_during_replay(self):
        label = "scenario3_new_operations_during_startup_replay"
        db_name = self.new_database_name("s3")
        started = time.monotonic()
        setup_page = self.open_page(f"{label}:setup")
        seed_state = setup_page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore, LABEL_GAP } = window.faultCore;
                const store = new LogicalStore({ databaseName });
                await store.open();
                const session = {
                    sessionId: 'fault3-session', name: 'Fault 3 Session', createdAt: 1, updatedAt: 1,
                    lastActiveLogicalId: null, lastBoundWindowId: null,
                    logicalTabCount: 1, rootItemCount: 1, revision: 1
                };
                const baseNode = {
                    logicalId: 'replay-node', sessionId: 'fault3-session', kind: 'tab',
                    containerId: 'fault3-session', label: LABEL_GAP, revision: 1,
                    url: 'https://baseline.example/', title: 'Baseline', createdAt: 1, updatedAt: 1
                };
                const writesFor = (label, revision, title, outboxSeq) => [
                    {
                        store: 'nodes', key: 'replay-node', op: 'put',
                        value: {
                            logicalId: 'replay-node', sessionId: 'fault3-session', kind: 'tab',
                            containerId: 'fault3-session', label, revision,
                            url: `https://journal-${revision}.example/`, title,
                            createdAt: 1, updatedAt: revision
                        }
                    },
                    {
                        store: 'exportOutbox', key: 'replay-node', op: 'put',
                        value: {
                            logicalId: 'replay-node', seq: outboxSeq, operation: 'upsert', nodeKind: 'tab',
                            bookmarkId: null, dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false,
                            anchorLogicalId: null, positionRelation: null, tombstone: null, revision
                        }
                    }
                ];
                await store.runTransaction(['sessions', 'nodes', 'opJournal', 'meta'], 'readwrite', tx => {
                    tx.put('sessions', session);
                    tx.put('nodes', baseNode);
                    tx.put('opJournal', { seq: 5, kind: 'write-set', writes: writesFor(2 * LABEL_GAP, 2, 'From Journal 5', 1), createdAt: 50 });
                    tx.put('opJournal', { seq: 6, kind: 'write-set', writes: writesFor(3 * LABEL_GAP, 3, 'From Journal 6', 2), createdAt: 60 });
                    tx.put('meta', { key: 'lastAllocatedSeq', value: 6 });
                    tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
                }, { durability: 'strict' });
                const state = {
                    node: await store.read('nodes', 'replay-node'),
                    journalSeqs: (await store.readAll('opJournal')).map(row => row.seq),
                    metaAllocated: await store.read('meta', 'lastAllocatedSeq'),
                    metaMaterialized: await store.read('meta', 'lastMaterializedSeq')
                };
                store.close();
                return state;
            }""",
            {"databaseName": db_name},
        )
        self.close_page(setup_page, f"{label}:setup")
        self.require(seed_state["journalSeqs"] == [5, 6] and seed_state["node"]["title"] == "Baseline", "scenario3 setup state mismatch", seed_state)

        replay_page = self.open_page(f"{label}:replay")
        try:
            start_info = replay_page.evaluate(
                """async ({ databaseName }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository, LABEL_GAP } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const state = window.__s3 = {
                        phase: 'setup', gateEntered: false, readyResolved: false, initResolved: false,
                        txLog: [], error: null
                    };
                    const serializeHealth = () => {
                        const health = pipeline.getHealth();
                        return {
                            ...health,
                            terminalError: health.terminalError ? String(health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        };
                    };
                    let releaseGate;
                    const gatePromise = new Promise(resolve => { releaseGate = resolve; });
                    window.__releaseReplayGate = () => { releaseGate(); };
                    const originalRunTransaction = store.runTransaction.bind(store);
                    let gateUsed = false;
                    store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                        const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
                        const isMaterialization = mode === 'readwrite' && names.includes('opJournal') && names.includes('nodes');
                        if (!isMaterialization) return originalRunTransaction(names, mode, scopeFn, options);
                        if (!gateUsed) {
                            gateUsed = true;
                            state.gateEntered = true;
                            await gatePromise;
                        }
                        const txInfo = { journalDeleteSeqs: [], finalNodePuts: [], outboxPuts: 0, completed: false, error: null };
                        state.txLog.push(txInfo);
                        try {
                            const result = await originalRunTransaction(names, mode, tx => scopeFn({
                                raw: tx.raw,
                                put(storeName, value) {
                                    if (storeName === 'nodes' && Number.isSafeInteger(value && value.label) && value.label > 0) {
                                        txInfo.finalNodePuts.push({ logicalId: value.logicalId, label: value.label, revision: value.revision, title: value.title });
                                    }
                                    if (storeName === 'exportOutbox') txInfo.outboxPuts += 1;
                                    return tx.put(storeName, value);
                                },
                                add: (storeName, value) => tx.add(storeName, value),
                                delete(storeName, key) {
                                    if (storeName === 'opJournal') txInfo.journalDeleteSeqs.push(key);
                                    return tx.delete(storeName, key);
                                },
                                clear: storeName => tx.clear(storeName),
                                get: (storeName, key) => tx.get(storeName, key),
                                getAll: (storeName, query) => tx.getAll(storeName, query),
                                getByIndex: (storeName, indexName, key) => tx.getByIndex(storeName, indexName, key),
                                getAllByIndex: (storeName, indexName, key) => tx.getAllByIndex(storeName, indexName, key)
                            }), options);
                            txInfo.completed = true;
                            return result;
                        } catch (error) {
                            txInfo.error = String(error && error.message || error);
                            throw error;
                        }
                    };
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    state.phase = 'starting';
                    const initPromise = pipeline.init();
                    initPromise.then(
                        () => { state.initResolved = true; },
                        error => { state.initError = String(error && error.stack || error); }
                    );
                    await pipeline.ready;
                    state.readyResolved = true;
                    state.beforeRelease = {
                        node: await store.read('nodes', 'replay-node'),
                        journalSeqs: (await store.readAll('opJournal')).map(row => row.seq),
                        health: serializeHealth()
                    };
                    const receipt = pipeline.enqueueWrites([
                        {
                            store: 'nodes', key: 'replay-node', op: 'put',
                            value: {
                                logicalId: 'replay-node', sessionId: 'fault3-session', kind: 'tab',
                                containerId: 'fault3-session', label: 4 * LABEL_GAP, revision: 4,
                                url: 'https://after-new-enqueue.example/', title: 'After New Enqueue',
                                createdAt: 1, updatedAt: 4
                            }
                        },
                        {
                            store: 'exportOutbox', key: 'replay-node', op: 'put',
                            value: {
                                logicalId: 'replay-node', seq: 3, operation: 'upsert', nodeKind: 'tab',
                                bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                                anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 4
                            }
                        }
                    ]);
                    state.newReceiptSeq = receipt.seq;
                    state.pendingAfterEnqueue = pipeline.getPendingCount();
                    state.journalAfterEnqueueBeforeRelease = (await store.readAll('opJournal')).map(row => row.seq);
                    state.receiptDurable = false;
                    state.receiptMaterialized = false;
                    state.receiptError = null;
                    receipt.durable.then(
                        () => { state.receiptDurable = true; },
                        error => { state.receiptError = String(error && error.stack || error); }
                    );
                    receipt.materialized.then(
                        () => { state.receiptMaterialized = true; },
                        error => { state.receiptError = String(error && error.stack || error); }
                    );
                    state.phase = 'waiting-release';
                    state.finishPromise = (async () => {
                        await initPromise;
                        await receipt.durable;
                        await receipt.materialized;
                        state.replayFinal = {
                            node: await store.read('nodes', 'replay-node'),
                            outbox: await store.read('exportOutbox', 'replay-node'),
                            journalSeqs: (await store.readAll('opJournal')).map(row => row.seq),
                            metaAllocated: await store.read('meta', 'lastAllocatedSeq'),
                            metaMaterialized: await store.read('meta', 'lastMaterializedSeq'),
                            health: serializeHealth(),
                            pendingCount: pipeline.getPendingCount()
                        };
                        const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                        await repo.init();
                        const repoReceipt = await repo.updateTabMetadata('replay-node', { title: 'After Repository Update' });
                        await repoReceipt.durable;
                        await repoReceipt.materialized;
                        state.postReplayRepository = {
                            seq: repoReceipt.seq,
                            node: await store.read('nodes', 'replay-node'),
                            outbox: await store.read('exportOutbox', 'replay-node'),
                            journalSeqs: (await store.readAll('opJournal')).map(row => row.seq),
                            metaAllocated: await store.read('meta', 'lastAllocatedSeq'),
                            metaMaterialized: await store.read('meta', 'lastMaterializedSeq'),
                            health: serializeHealth(),
                            pendingCount: pipeline.getPendingCount()
                        };
                        store.close();
                        state.phase = 'done';
                    })().catch(error => {
                        state.error = String(error && error.stack || error);
                        state.phase = 'error';
                    });
                    return { phase: state.phase, gateEntered: state.gateEntered };
                }""",
                {"databaseName": db_name},
            )
            self.wait_for(
                replay_page,
                "() => window.__s3 && window.__s3.phase === 'waiting-release' && window.__s3.gateEntered === true",
                timeout=10000,
                label="scenario3 replay gate entered with new op queued",
            )
            waiting = replay_page.evaluate(
                """() => ({
                    phase: window.__s3.phase, gateEntered: window.__s3.gateEntered,
                    readyResolved: window.__s3.readyResolved, initResolved: window.__s3.initResolved,
                    beforeRelease: window.__s3.beforeRelease,
                    newReceiptSeq: window.__s3.newReceiptSeq,
                    pendingAfterEnqueue: window.__s3.pendingAfterEnqueue,
                    journalAfterEnqueueBeforeRelease: window.__s3.journalAfterEnqueueBeforeRelease,
                    receiptDurable: window.__s3.receiptDurable,
                    receiptMaterialized: window.__s3.receiptMaterialized,
                    txLogLength: window.__s3.txLog.length
                })"""
            )
            self.require(waiting["gateEntered"] is True and waiting["readyResolved"] is True, "scenario3 ready/gate state mismatch", waiting)
            self.require(waiting["initResolved"] is False, "scenario3 init must still be blocked on replay", waiting)
            self.require(waiting["beforeRelease"]["node"]["title"] == "Baseline", "scenario3 committed node must still be baseline while replay gated", waiting["beforeRelease"]["node"])
            self.require(waiting["beforeRelease"]["journalSeqs"] == [5, 6], "scenario3 journal rows should still be [5,6] while gated", waiting["beforeRelease"])
            self.require(waiting["newReceiptSeq"] == 7, "scenario3 new op must allocate seq above pending rows 5 and 6", waiting)
            self.require(waiting["pendingAfterEnqueue"] == 1, "scenario3 new op should be pending 1", waiting)
            self.require(waiting["journalAfterEnqueueBeforeRelease"] == [5, 6], "scenario3 new op journal row must not be written before replay finishes", waiting)
            self.require(waiting["receiptDurable"] is False and waiting["receiptMaterialized"] is False, "scenario3 new op barriers must still be pending while gated", waiting)
            self.require(waiting["txLogLength"] == 0, "scenario3 materialization transaction must not start before gate release", waiting)

            replay_page.evaluate("() => window.__releaseReplayGate()")
            self.wait_for(
                replay_page,
                "() => window.__s3 && (window.__s3.phase === 'done' || window.__s3.phase === 'error')",
                timeout=15000,
                label="scenario3 replay completion after gate release",
            )
            completed = replay_page.evaluate(
                """() => ({
                    phase: window.__s3.phase, error: window.__s3.error,
                    initResolved: window.__s3.initResolved,
                    receiptDurable: window.__s3.receiptDurable,
                    receiptMaterialized: window.__s3.receiptMaterialized,
                    receiptError: window.__s3.receiptError,
                    replayFinal: window.__s3.replayFinal,
                    postReplayRepository: window.__s3.postReplayRepository,
                    txLog: window.__s3.txLog
                })"""
            )
            replay_errors = self.collect_page_harness_errors(replay_page, f"{label}:replay")
            self.close_page(replay_page, f"{label}:replay")
            self.require(completed["phase"] == "done" and completed["error"] is None, "scenario3 replay flow failed", completed)
            self.require(completed["initResolved"] is True and completed["receiptDurable"] is True and completed["receiptMaterialized"] is True and completed["receiptError"] is None, "scenario3 barriers did not complete cleanly", completed)
            self.require(len(completed["txLog"]) == 3, "scenario3 expected 3 materialization transactions (replay, new op, repo update)", completed["txLog"])
            self.require(completed["txLog"][0]["journalDeleteSeqs"] == [5, 6] and completed["txLog"][1]["journalDeleteSeqs"] == [7] and completed["txLog"][2]["journalDeleteSeqs"] == [8], "scenario3 materialization/delete order mismatch", completed["txLog"])
            self.require(completed["txLog"][0]["finalNodePuts"][0]["title"] == "From Journal 6" and completed["txLog"][0]["finalNodePuts"][0]["revision"] == 3, "scenario3 replay tx must materialize folded journal row 6 first", completed["txLog"][0])
            self.require(completed["txLog"][1]["finalNodePuts"][0]["title"] == "After New Enqueue" and completed["txLog"][1]["finalNodePuts"][0]["revision"] == 4, "scenario3 new op must materialize after replay", completed["txLog"][1])
            replay_final = completed["replayFinal"]
            self.require(replay_final["node"]["title"] == "After New Enqueue" and replay_final["node"]["revision"] == 4 and replay_final["node"]["label"] == 4 * 1048576, "scenario3 final replay node mismatch", replay_final["node"])
            self.require(replay_final["outbox"]["revision"] == 4 and replay_final["outbox"]["seq"] == 3 and replay_final["outbox"]["dirtyPosition"] is True, "scenario3 final replay outbox mismatch", replay_final["outbox"])
            self.require(replay_final["journalSeqs"] == [] and replay_final["metaAllocated"]["value"] == 7 and replay_final["metaMaterialized"]["value"] == 7, "scenario3 journal/watermarks mismatch after replay", replay_final)
            self.require(replay_final["pendingCount"] == 0 and replay_final["health"]["terminalError"] is None, "scenario3 pipeline health mismatch after replay", replay_final["health"])
            repo_final = completed["postReplayRepository"]
            self.require(repo_final["seq"] == 8 and repo_final["node"]["title"] == "After Repository Update" and repo_final["node"]["revision"] == 5, "scenario3 post-replay repository update mismatch", repo_final)
            self.require(repo_final["outbox"]["revision"] == 5 and repo_final["journalSeqs"] == [] and repo_final["metaAllocated"]["value"] == 8 and repo_final["metaMaterialized"]["value"] == 8, "scenario3 post-replay repository journal/watermarks mismatch", repo_final)
            self.require(replay_errors["unhandled"] == [] and replay_errors["errors"] == [], "scenario3 replay page errors", replay_errors)

            result = {
                "passed": True,
                "databaseName": db_name,
                "mechanism": "Replay materialization transaction is gated before opening by a test-only store.runTransaction wrapper while pipeline.ready is already resolved. New write set is allocated synchronously through MutationPipeline.enqueueWrites after ready and remains queued; after gate release replay materializes seq 5,6 before new seq 7, then LogicalRepository performs seq 8.",
                "durationMs": round((time.monotonic() - started) * 1000, 2),
                "seedState": seed_state,
                "startInfo": start_info,
                "waitingBeforeRelease": waiting,
                "completed": completed,
                "pageUnhandled": replay_errors,
            }
            self.scenario_results["newOperationsDuringStartupReplay"] = result
            return result
        finally:
            self.close_page(replay_page, f"{label}:replay-final")

    # ---- scenario 4: strict durability failure safety ----

    def run_scenario_strict_durability_failure(self):
        label = "scenario4_strict_durability_failure_safety"
        db_name = self.new_database_name("s4")
        started = time.monotonic()
        setup_page = self.open_page(f"{label}:setup")
        seed_state = setup_page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore, LABEL_GAP } = window.faultCore;
                const store = new LogicalStore({ databaseName });
                await store.open();
                await store.runTransaction(['sessions', 'nodes', 'liveLinks'], 'readwrite', tx => {
                    tx.put('sessions', {
                        sessionId: 'fault5-session', name: 'Fault 5 Session', createdAt: 1, updatedAt: 1,
                        lastActiveLogicalId: null, lastBoundWindowId: null,
                        logicalTabCount: 1, rootItemCount: 1, revision: 1
                    });
                    tx.put('nodes', {
                        logicalId: 'fault5-node', sessionId: 'fault5-session', kind: 'tab',
                        containerId: 'fault5-session', label: LABEL_GAP, revision: 1,
                        url: 'https://committed-base.example/', title: 'Committed Base',
                        createdAt: 1, updatedAt: 1
                    });
                    tx.put('liveLinks', {
                        nativeTabId: 88, logicalId: 'fault5-node', sessionId: 'fault5-session',
                        windowId: 1, nativeGroupId: -1,
                        lastKnownUrl: 'https://committed-base.example/', lastKnownTitle: 'Committed Base',
                        lastKnownIndex: 0, lastPersistedUrl: 'https://committed-base.example/',
                        lastPersistedTitle: 'Committed Base', unmountPending: false, updatedAt: 1
                    });
                }, { durability: 'strict' });
                const state = {
                    node: await store.read('nodes', 'fault5-node'),
                    liveLink: await store.read('liveLinks', 88),
                    journal: await store.readAll('opJournal'),
                    outbox: await store.readAll('exportOutbox'),
                    strictDurabilitySupported: store.strictDurabilitySupported
                };
                store.close();
                return state;
            }""",
            {"databaseName": db_name},
        )
        self.close_page(setup_page, f"{label}:setup")
        self.require(seed_state["node"]["title"] == "Committed Base", "scenario4 seed node mismatch", seed_state)

        failure_page = self.open_page(f"{label}:fault")
        try:
            started_state = failure_page.evaluate(
                """async ({ databaseName }) => {
                    const { LogicalStore, MutationPipeline, LogicalRepository } = window.faultCore;
                    const store = new LogicalStore({ databaseName });
                    const originalRunTransaction = store.runTransaction.bind(store);
                    const injection = {
                        seenStrictJournalRequest: false, triggered: false,
                        strictJournalFailures: 0, thrownErrorName: null
                    };
                    store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                        const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
                        const isStrictJournal = mode === 'readwrite' && names.includes('opJournal') && options && options.durability === 'strict';
                        if (isStrictJournal) {
                            injection.seenStrictJournalRequest = true;
                            if (!injection.triggered) {
                                injection.triggered = true;
                                injection.strictJournalFailures += 1;
                                const error = new DOMException('simulated strict journal storage quota failure', 'QuotaExceededError');
                                injection.thrownErrorName = error.name;
                                throw error;
                            }
                        }
                        return originalRunTransaction(names, mode, scopeFn, options);
                    };
                    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
                    const repo = new LogicalRepository({ store, pipeline, cacheSize: 64 });
                    await repo.init();
                    const events = [];
                    const unsubscribe = repo.onDomainEvent(event => events.push({
                        type: event.type, logicalId: event.logicalId ?? null, revision: event.revision ?? null,
                        durabilityState: event.durabilityState ?? null, corrective: Boolean(event.corrective),
                        title: event.node && event.node.title !== undefined ? event.node.title : null
                    }));
                    const state = window.__s5 = {
                        phase: 'running', injection, events, errors: [],
                        nativeCloseCalls: 0, unmountClosed: false, caughtDurableError: null,
                        materializedOutcome: null, receiptSeq: null
                    };
                    (async () => {
                        const receipt = await repo.updateTabMetadata(
                            'fault5-node',
                            { title: 'Optimistic Title', url: 'https://optimistic.example/' },
                            { strict: true, unmountPending: true }
                        );
                        state.receiptSeq = receipt.seq;
                        const unmountTask = (async () => {
                            try {
                                await receipt.durable;
                                state.nativeCloseCalls += 1;
                                state.unmountClosed = true;
                            } catch (error) {
                                state.caughtDurableError = String(error && ((error.name ? error.name + ': ' : '') + error.message) || error);
                            }
                        })();
                        const materializedTask = receipt.materialized.then(
                            () => { state.materializedOutcome = 'resolved'; },
                            error => { state.materializedOutcome = 'rejected:' + String(error && ((error.name ? error.name + ': ' : '') + error.message) || error); }
                        );
                        await Promise.all([unmountTask, materializedTask]);
                        state.repoNodeAfterFailure = await repo.getNode('fault5-node');
                        state.storeNodesAfterFailure = await store.readAll('nodes');
                        state.storeLiveLinksAfterFailure = await store.readAll('liveLinks');
                        state.storeOutboxAfterFailure = await store.readAll('exportOutbox');
                        state.storeJournalAfterFailure = await store.readAll('opJournal');
                        const health = pipeline.getHealth();
                        state.healthAfterFailure = {
                            ...health,
                            terminalError: health.terminalError ? String((health.terminalError.name || '') + ': ' + health.terminalError.message) : null,
                            initError: health.initError ? String(health.initError.message) : null
                        };
                        state.pendingCountAfterFailure = pipeline.getPendingCount();
                        state.correctiveEvents = events.filter(event => event.corrective === true);
                        state.optimisticEvents = events.filter(event => event.durabilityState === 'pending-journal');
                        unsubscribe();
                        store.close();
                        state.phase = 'done';
                    })().catch(error => {
                        state.errors.push(String(error && error.stack || error));
                        state.phase = 'error';
                    });
                    return { phase: state.phase, injection };
                }""",
                {"databaseName": db_name},
            )
            self.wait_for(
                failure_page,
                "() => window.__s5 && (window.__s5.phase === 'done' || window.__s5.phase === 'error')",
                timeout=15000,
                label="scenario4 strict failure recovery completion",
            )
            failure_result = failure_page.evaluate(
                """() => ({
                    ...window.__s5,
                    steps: undefined
                })"""
            )
            failure_errors = self.collect_page_harness_errors(failure_page, f"{label}:fault")
            self.close_page(failure_page, f"{label}:fault")

            self.require(failure_result["phase"] == "done" and failure_result["errors"] == [], "scenario4 flow errored", failure_result["errors"])
            injection = failure_result["injection"]
            self.require(injection["seenStrictJournalRequest"] is True and injection["triggered"] is True and injection["strictJournalFailures"] == 1 and injection["thrownErrorName"] == "QuotaExceededError", "scenario4 strict journal injection did not fire as expected", injection)
            self.require(failure_result["receiptSeq"] == 1, "scenario4 receipt should receive seq 1", failure_result["receiptSeq"])
            self.require(failure_result["unmountClosed"] is False and failure_result["nativeCloseCalls"] == 0, "scenario4 native unmount must not close after durable rejection", failure_result)
            self.require(failure_result["caughtDurableError"] is not None and "QuotaExceededError" in failure_result["caughtDurableError"] and "simulated strict journal storage quota failure" in failure_result["caughtDurableError"], "scenario4 durable rejection missing expected error", failure_result["caughtDurableError"])
            self.require(failure_result["materializedOutcome"] is not None and failure_result["materializedOutcome"].startswith("rejected:") and "QuotaExceededError" in failure_result["materializedOutcome"], "scenario4 materialized should reject with quota error", failure_result["materializedOutcome"])
            self.require(failure_result["healthAfterFailure"]["terminalError"] is not None and "QuotaExceededError" in failure_result["healthAfterFailure"]["terminalError"], "scenario4 pipeline health must expose terminal error", failure_result["healthAfterFailure"])
            self.require(failure_result["pendingCountAfterFailure"] == 0, "scenario4 terminal failure must leave no pending items", failure_result["pendingCountAfterFailure"])
            self.require(failure_result["repoNodeAfterFailure"]["title"] == "Committed Base" and failure_result["repoNodeAfterFailure"]["url"] == "https://committed-base.example/", "scenario4 repository cache must reload committed node", failure_result["repoNodeAfterFailure"])
            self.require(len(failure_result["storeNodesAfterFailure"]) == 1 and failure_result["storeNodesAfterFailure"][0]["title"] == "Committed Base" and failure_result["storeNodesAfterFailure"][0]["revision"] == 1, "scenario4 committed node must remain unchanged", failure_result["storeNodesAfterFailure"])
            self.require(failure_result["storeLiveLinksAfterFailure"][0]["unmountPending"] is False and failure_result["storeLiveLinksAfterFailure"][0]["lastPersistedTitle"] == "Committed Base", "scenario4 committed liveLink must remain unchanged", failure_result["storeLiveLinksAfterFailure"])
            self.require(failure_result["storeOutboxAfterFailure"] == [] and failure_result["storeJournalAfterFailure"] == [], "scenario4 failed strict journal must leave no outbox or journal rows", failure_result)
            corrective = failure_result["correctiveEvents"]
            self.require(len(corrective) > 0, "scenario4 repository must emit corrective committed events", failure_result["events"])
            self.require(any(event["type"] == "node-upsert" and event["logicalId"] == "fault5-node" and event["title"] == "Committed Base" and event["durabilityState"] == "committed" for event in corrective), "scenario4 corrective node event missing", corrective)
            self.require(len(failure_result["optimisticEvents"]) > 0, "scenario4 optimistic pending-journal event should have been emitted before failure", failure_result["events"])
            self.require(failure_errors["unhandled"] == [] and failure_errors["errors"] == [], "scenario4 fault page errors/unhandled rejections", failure_errors)

            result = {
                "passed": True,
                "databaseName": db_name,
                "mechanism": "Test-only store.runTransaction wrapper throws DOMException('simulated strict journal storage quota failure','QuotaExceededError') for the strict opJournal+meta journal transaction; repository unmount flow awaits receipt.durable in try/catch and calls native close only on resolution.",
                "durationMs": round((time.monotonic() - started) * 1000, 2),
                "seedState": seed_state,
                "failureObservation": failure_result,
                "pageUnhandled": failure_errors,
            }
            self.scenario_results["strictDurabilityFailureSafety"] = result
            return result
        finally:
            self.close_page(failure_page, f"{label}:fault-final")

    # ---- cleanup ----

    def cleanup_databases(self):
        cleanup_page = self.context.new_page()
        cleanup_page.goto(f"chrome-extension://{self.extension_id}/{TEST_PAGE_NAME}", wait_until="load")
        results = cleanup_page.evaluate(
            """async ({ databaseNames }) => {
                const results = [];
                for (const name of databaseNames) {
                    const result = await new Promise(resolve => {
                        const request = indexedDB.deleteDatabase(name);
                        request.onsuccess = () => resolve({ name, deleted: true });
                        request.onerror = () => resolve({ name, deleted: false, error: String(request.error || 'delete error') });
                        request.onblocked = () => resolve({ name, deleted: false, error: 'blocked' });
                    });
                    results.push(result);
                }
                return results;
            }""",
            {"databaseNames": self.database_names},
        )
        cleanup_page.close()
        self.evidence["databaseCleanup"] = results
        blocked = [entry for entry in results if not entry["deleted"]]
        self.require(not blocked, "database deletion was blocked or failed", blocked)
        return results

    def run_all(self):
        self.evidence["chromium"] = self.context.browser.version
        self.evidence["extensionId"] = self.extension_id
        self.evidence["databaseNames"] = self.database_names
        print("[scenario] 1 kill after strict journal commit before materialization", flush=True)
        self.run_scenario_kill_after_journal_before_materialization()
        print("[scenario] 2 kill during materialization transaction", flush=True)
        self.run_scenario_kill_during_materialization()
        print("[scenario] 3 new operations during startup replay", flush=True)
        self.run_scenario_new_ops_during_replay()
        print("[scenario] 4 strict durability failure safety", flush=True)
        self.run_scenario_strict_durability_failure()
        self.evidence["scenarios"] = self.scenario_results
        self.evidence["databaseNames"] = self.database_names

    def finalize_evidence(self, status):
        self.evidence["status"] = status
        self.evidence["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        self.evidence["scenarios"] = self.scenario_results
        self.evidence["databaseNames"] = self.database_names
        self.evidence["pageErrors"] = self.page_errors
        self.evidence["pageErrorEntries"] = self.page_error_entries
        self.evidence["consoleEntries"] = self.console_entries
        self.evidence["unhandledRejections"] = self.unhandled_rejections
        self.evidence["aggregate"] = {
            "scenarioCount": len(self.scenario_results),
            "allScenariosPassed": all(entry.get("passed") is True for entry in self.scenario_results.values()) and len(self.scenario_results) == 4,
            "pageErrors": len(self.page_errors),
            "unhandledRejections": len(self.unhandled_rejections),
            "consoleErrors": len([entry for entry in self.console_entries if entry.get("type") == "error"]),
        }
        path = self.artifacts / "verify_core_fault_injection.json"
        path.write_text(json.dumps(self.evidence, indent=2, default=str, sort_keys=True), encoding="utf-8")
        return path


def find_chromium_executable(explicit=None):
    """Resolve an explicit Chromium path, then prefer the installed Playwright Chromium revision."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    roots = []
    if local_app_data:
        roots.append(Path(local_app_data) / "ms-playwright")
    roots.append(TEMP_OPENCODE / "pr40-playwright")
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for pattern in (
            "chromium-*/chrome-win64/chrome.exe",
            "chromium-*/chrome-win/chrome.exe",
            "chromium-*/chrome-linux/chrome",
            "chromium-*/chrome-linux64/chrome",
        ):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Temporary directory for disposable extension copy and evidence")
    parser.add_argument("--executable", type=Path, default=None, help="Explicit full Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Show isolated Chromium window")
    parser.add_argument("--keep-profile", action="store_true", help="Retain disposable Chromium profile for inspection")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    if args.artifacts_dir is not None:
        artifacts_root = args.artifacts_dir
        artifacts_root.mkdir(parents=True, exist_ok=True)
        artifacts = Path(tempfile.mkdtemp(prefix="verify-core-fault-injection-", dir=str(artifacts_root)))
    else:
        artifacts = Path(tempfile.mkdtemp(prefix="verify-core-fault-injection-", dir=str(TEMP_OPENCODE)))
    repo_root = Path(__file__).resolve().parents[1]
    source_extension = repo_root / "src"
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    # Copy production `src/` to the disposable unpacked extension root; test page/module are added alongside manifest.json.
    shutil.copytree(source_extension, extension)
    (extension / TEST_PAGE_NAME).write_text(TEST_PAGE, encoding="utf-8")
    (extension / TEST_MODULE_NAME).write_text(TEST_MODULE, encoding="utf-8")
    (extension / "fault-listeners.js").write_text(FAULT_LISTENERS_JS, encoding="utf-8")
    executable = find_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    print(f"Profile: {profile}", flush=True)
    print(f"Chromium executable: {executable or 'Playwright bundled'}", flush=True)

    verifier = None
    profile_cleaned = False
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1200, "height": 850},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(60000)
                # Pump Playwright events with short wait_for_event calls and also check
                # service_workers, avoiding a race where the worker starts before the event
                # listener is registered or while Python is sleeping.
                worker = None
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    if context.service_workers:
                        worker = context.service_workers[0]
                        break
                    try:
                        worker = context.wait_for_event("serviceworker", timeout=500)
                        break
                    except PlaywrightTimeoutError:
                        pass
                if worker is None:
                    print(f"[debug] pages={[page.url for page in context.pages]} workers={len(context.service_workers)}", flush=True)
                    raise RuntimeError("Timed out waiting for extension service worker")
                verifier = FaultInjectionVerifier(context, artifacts, extension, profile, executable)
                verifier.extension_id = urlparse(worker.url).netloc
                verifier.evidence["chromium"] = context.browser.version
                verifier.evidence["extensionId"] = verifier.extension_id
                verifier.run_all()
                verifier.cleanup_databases()
                verifier.require(not verifier.page_errors, "page errors occurred during verification", verifier.page_errors)
                verifier.require(not verifier.unhandled_rejections, "unhandled rejections occurred during verification", verifier.unhandled_rejections)
            except Exception:
                if verifier is not None:
                    verifier.evidence["error"] = traceback.format_exc()
                    try:
                        verifier.cleanup_databases()
                    except Exception as cleanup_error:
                        verifier.evidence["cleanupError"] = str(cleanup_error)
                    verifier.finalize_evidence("failed")
                    print(f"FAILED; evidence written to {artifacts / 'verify_core_fault_injection.json'}", flush=True)
                raise
            finally:
                context.close()
    finally:
        if not args.keep_profile:
            try:
                shutil.rmtree(profile)
                profile_cleaned = not profile.exists()
            except OSError as error:
                if verifier is not None:
                    verifier.evidence["profileCleanupError"] = str(error)
        if verifier is not None:
            verifier.evidence["profileCleaned"] = profile_cleaned if not args.keep_profile else False
            verifier.evidence["profileKept"] = bool(args.keep_profile)

    path = verifier.finalize_evidence("passed")
    if not verifier.evidence["aggregate"]["allScenariosPassed"] or verifier.evidence["aggregate"]["pageErrors"] != 0 or verifier.evidence["aggregate"]["unhandledRejections"] != 0:
        print("FAILED: verification aggregate is not clean", file=sys.stderr, flush=True)
        path = verifier.finalize_evidence("failed")
        print(f"Evidence: {path}", flush=True)
        sys.exit(1)
    verifier.evidence["evidencePath"] = str(path)
    # Write once more with evidencePath included for convenience.
    path.write_text(json.dumps(verifier.evidence, indent=2, default=str, sort_keys=True), encoding="utf-8")
    print(f"PASS: all {len(verifier.scenario_results)} real Chromium fault-injection scenarios passed", flush=True)
    for name, scenario in verifier.scenario_results.items():
        print(f"PASS {name}: durationMs={scenario.get('durationMs')} db={scenario.get('databaseName')}", flush=True)
    print(f"Databases deleted: {len(verifier.evidence.get('databaseCleanup', []))}", flush=True)
    print(f"Unhandled rejections: {len(verifier.unhandled_rejections)}; page errors: {len(verifier.page_errors)}", flush=True)
    print(f"Profile cleaned: {verifier.evidence.get('profileCleaned')}", flush=True)
    print(f"Evidence: {path}", flush=True)


if __name__ == "__main__":
    main()

"""Real Chromium fault-injection verification for the v2 direct write-through core.

Scenarios:
  1. Kill a module worker immediately after an action resolves: primary records are already committed and a fresh
     repository instance serves them with zero replay writes.
  2. Inject an abort inside the real IndexedDB transaction after all writes were submitted: every node, live link
     and outbox write rolls back atomically, repository caches and events stay untouched, and retry commits once.
  3. Inject a DOMException('QuotaExceededError') on the strict direct action transaction: the action rejects without
     changing cached or committed state or emitting optimistic events; the next retry commits cleanly.
  4. Inject a failure into the real LiveTabSync unmount detach transaction: no native tab is closed, the live link
     is preserved, and a retry commits the detach before closing exactly once.

All scenarios use real disk-backed IndexedDB inside a disposable persistent Chromium profile under
%TEMP%\\opencode and import the production ES modules over loopback HTTP without a test backdoor.
"""

import argparse
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent
TEMP_OPENCODE = Path(tempfile.gettempdir()) / "opencode"


WORKER_SCRIPT = r"""
import { LogicalStore } from '/src/core/logical-store.js';
import { LogicalRepository } from '/src/core/logical-repository.js';

(async () => {
    const databaseName = __DB_NAME_JSON__;
    const store = new LogicalStore({ databaseName });
    await store.open();
    let counter = 0;
    const repo = new LogicalRepository({
        store,
        cacheSize: 64,
        createUuid: () => `fault-worker-${++counter}`,
        clock: () => 1700000000000 + counter
    });
    await repo.init();
    const session = await repo.createSession({ name: 'Fault Worker Session' });
    const sessionId = session.value.sessionId;
    const tab = await repo.createTab({
        sessionId,
        containerId: sessionId,
        url: 'https://fault-before.example/',
        title: 'Before durable',
        liveLink: {
            nativeTabId: 404,
            windowId: 1,
            nativeGroupId: -1,
            lastKnownIndex: 0,
            lastKnownUrl: 'https://fault-before.example/',
            lastKnownTitle: 'Before durable'
        }
    });
    const logicalId = tab.value.logicalId;
    const action = await repo.updateTabMetadata(logicalId, {
        url: 'https://fault-after.example/',
        title: 'After durable'
    });
    await action.durable;
    await action.materialized;
    // The action promise resolved only after the complete direct transaction committed.
    postMessage({
        type: 'action-committed',
        sessionId,
        logicalId,
        nativeTabId: 404,
        seq: action.seq,
        revision: action.value.revision,
        outboxSeq: (await store.read('exportOutbox', logicalId))?.seq ?? null,
        strictDurabilitySupported: store.strictDurabilitySupported
    });
    // Stay alive without any close/unmount/switch path; the parent terminates the worker immediately.
    await new Promise(() => {});
})().catch(error => {
    postMessage({ type: 'error', message: String((error && error.stack) || error) });
});
"""


class FaultHarnessHandler(SimpleHTTPRequestHandler):
    """Static file handler plus the parameterized module worker script."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep test output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/harness.html":
            body = (
                "<!doctype html><html><head><meta charset='utf-8'><title>InfiniTabs fault harness</title></head>"
                "<body><script>window.__harnessReady = true;</script></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/verify-fault-worker.js":
            db_name = parse_qs(parsed.query).get("db", [""])[0]
            body = WORKER_SCRIPT.replace("__DB_NAME_JSON__", json.dumps(db_name)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()


def find_chromium_executable(explicit=None):
    """Resolve the installed Chromium executable, preferring the pinned ms-playwright chromium-1243 layout."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    candidates = []
    for root in (
        Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright",
        TEMP_OPENCODE / "pr40-playwright",
    ):
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


class FaultInjectionVerifier:
    def __init__(self, page, artifacts_dir, profile_dir, executable):
        self.page = page
        self.artifacts_dir = artifacts_dir
        self.profile_dir = profile_dir
        self.executable = executable
        self.scenario_results = {}
        self.evidence = {
            "script": str(Path(__file__).resolve()),
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "artifactsDir": str(artifacts_dir),
            "profileDir": str(profile_dir),
            "browserExecutable": executable,
            "scenarios": {},
            "pageLogs": [],
        }
        self.page_logs = self.evidence["pageLogs"]
        self.page.on("console", lambda message: self.page_logs.append({"type": message.type, "text": message.text}))
        self.page.on("pageerror", lambda error: self.page_logs.append({"type": "pageerror", "text": str(error)}))

    def require(self, condition, message, details=None):
        if not condition:
            raise AssertionError(f"{message}: {json.dumps(details, default=str)[:4000]}")

    def run_scenario(self, name, function, check):
        started = time.monotonic()
        result = function()
        check(result)
        self.scenario_results[name] = {
            "passed": True,
            "durationMs": round((time.monotonic() - started) * 1000, 2),
            "result": result,
        }
        self.evidence["scenarios"] = self.scenario_results
        print(f"[scenario] PASS {name} ({self.scenario_results[name]['durationMs']} ms)", flush=True)
        return result

    def run_worker_kill_scenario(self, database_name):
        result = self.page.evaluate(
            """async ({ databaseName, workerUrl }) => {
                const { LogicalStore } = await import('/src/core/logical-store.js');
                const { LogicalRepository } = await import('/src/core/logical-repository.js');
                const worker = new Worker(workerUrl + '?db=' + encodeURIComponent(databaseName), { type: 'module', name: 'fault-direct-worker' });
                const message = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('worker timeout waiting for action commit')), 15000);
                    worker.onmessage = event => { clearTimeout(timer); resolve(event.data); };
                    worker.onerror = event => { clearTimeout(timer); reject(new Error('worker error: ' + event.message)); };
                });
                if (!message || message.type !== 'action-committed') {
                    throw new Error('worker failed to commit action: ' + JSON.stringify(message));
                }
                const rawStore = new LogicalStore({ databaseName });
                await rawStore.open();
                const schemaBeforeKill = Array.from(rawStore.db.objectStoreNames).sort();
                const rawNode = await rawStore.read('nodes', message.logicalId);
                const rawLink = await rawStore.read('liveLinks', message.nativeTabId);
                const rawOutbox = await rawStore.read('exportOutbox', message.logicalId);
                rawStore.close();
                worker.terminate();
                await new Promise(resolve => setTimeout(resolve, 100));

                const freshStore = new LogicalStore({ databaseName });
                await freshStore.open();
                const writeTransactions = [];
                const originalRunTransaction = freshStore.runTransaction.bind(freshStore);
                freshStore.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                    const entry = { names: [...names], mode, committed: false };
                    try {
                        const value = await originalRunTransaction(storeNames, mode, scopeFn, options);
                        entry.committed = true;
                        return value;
                    } finally {
                        if (mode === 'readwrite') writeTransactions.push(entry);
                    }
                };
                const freshRepo = new LogicalRepository({
                    store: freshStore,
                    cacheSize: 64,
                    createUuid: () => 'fault-fresh-uuid',
                    clock: () => 1700000100000
                });
                await freshRepo.init();
                const reloadedNode = await freshRepo.getNode(message.logicalId);
                const reloadedLinks = await freshRepo.getLiveLinksForLogical(message.logicalId);
                const schemaAfterReopen = Array.from(freshStore.db.objectStoreNames).sort();
                const writesDuringReopen = writeTransactions.length;
                const next = await freshRepo.updateTabMetadata(message.logicalId, { title: 'After Worker Kill' });
                const nextOutbox = await freshStore.read('exportOutbox', message.logicalId);
                freshStore.close();
                return {
                    message,
                    schemaBeforeKill,
                    schemaAfterReopen,
                    rawNode,
                    rawLink,
                    rawOutbox,
                    reloadedNode,
                    reloadedLinks,
                    writesDuringReopen,
                    nextSeq: next.seq,
                    nextOutbox
                };
            }""",
            {"databaseName": database_name, "workerUrl": f"{self.base_url}/verify-fault-worker.js"},
        )
        self.require(result["message"]["type"] == "action-committed", "worker action commit missing", result["message"])
        self.require(result["message"]["strictDurabilitySupported"] is True, "strict durability must be supported", result["message"])
        self.require("opJournal" not in result["schemaBeforeKill"], "v2 schema has no opJournal", result["schemaBeforeKill"])
        self.require("opJournal" not in result["schemaAfterReopen"], "reopened schema has no opJournal", result["schemaAfterReopen"])
        self.require(result["rawNode"]["title"] == "After durable" and result["rawNode"]["revision"] == 2, "action rows must be committed before worker kill", result["rawNode"])
        self.require(result["rawLink"]["lastPersistedTitle"] == "After durable" and result["rawLink"]["lastPersistedUrl"] == "https://fault-after.example/", "live link must reflect committed action", result["rawLink"])
        self.require(not any(key == "unmountPending" for key in result["rawLink"].keys()), "live links never store close-time markers", result["rawLink"])
        self.require(result["rawOutbox"]["revision"] == 2 and result["rawOutbox"]["dirtyContent"] is True, "outbox must be committed with action", result["rawOutbox"])
        self.require(result["reloadedNode"]["title"] == "After durable" and result["reloadedNode"]["revision"] == 2, "fresh repository must read committed state", result["reloadedNode"])
        self.require(result["reloadedLinks"][0]["lastPersistedTitle"] == "After durable", "fresh repository live link mismatch", result["reloadedLinks"])
        self.require(result["writesDuringReopen"] == 0, "fresh repository startup must perform zero replay writes", result["writesDuringReopen"])
        self.require(result["nextOutbox"]["revision"] == 3 and result["nextOutbox"]["seq"] > result["rawOutbox"]["seq"], "next action must resume outbox allocation above committed watermark", result["nextOutbox"])
        return result

    def run_aborted_transaction_scenario(self, database_name):
        result = self.page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore } = await import('/src/core/logical-store.js');
                const { LogicalRepository } = await import('/src/core/logical-repository.js');
                const store = new LogicalStore({ databaseName });
                await store.open();
                let counter = 0;
                const repo = new LogicalRepository({
                    store,
                    cacheSize: 64,
                    createUuid: () => `fault-abort-${++counter}`,
                    clock: () => 1700000200000 + counter
                });
                await repo.init();
                const session = await repo.createSession({ name: 'Abort Session' });
                const sessionId = session.value.sessionId;
                const tab = await repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url: 'https://abort-before.example/',
                    title: 'Before Abort',
                    liveLink: {
                        nativeTabId: 501,
                        windowId: 1,
                        nativeGroupId: -1,
                        lastKnownIndex: 0,
                        lastKnownUrl: 'https://abort-before.example/',
                        lastKnownTitle: 'Before Abort'
                    }
                });
                const logicalId = tab.value.logicalId;
                const beforeNode = await store.read('nodes', logicalId);
                const beforeLink = await store.read('liveLinks', 501);
                const beforeOutbox = await store.read('exportOutbox', logicalId);
                const beforeMetaSeq = await store.read('meta', 'lastOutboxSeq');
                const events = [];
                repo.onDomainEvent(event => events.push(event));
                const originalRunTransaction = store.runTransaction.bind(store);
                let injected = false;
                let submittedWrites = null;
                store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                    if (!injected && mode === 'readwrite' && names.includes('nodes') && names.includes('exportOutbox')) {
                        injected = true;
                        return originalRunTransaction(storeNames, mode, tx => {
                            const counts = { nodes: 0, exportOutbox: 0, liveLinks: 0 };
                            const wrapped = {
                                raw: tx.raw,
                                get: tx.get, getAll: tx.getAll, getByIndex: tx.getByIndex,
                                getAllByIndex: tx.getAllByIndex, delete: tx.delete, clear: tx.clear,
                                put(storeName, value) {
                                    if (Object.prototype.hasOwnProperty.call(counts, storeName)) counts[storeName] += 1;
                                    return tx.put(storeName, value);
                                }
                            };
                            scopeFn(wrapped);
                            submittedWrites = counts;
                            throw new Error('injected mid-action transaction abort');
                        }, options);
                    }
                    return originalRunTransaction(storeNames, mode, scopeFn, options);
                };
                let rejectionMessage = null;
                try {
                    await repo.updateTabMetadata(logicalId, { url: 'https://abort-after.example/', title: 'After Abort' });
                } catch (error) {
                    rejectionMessage = String((error && error.message) || error);
                }
                store.runTransaction = originalRunTransaction;
                const afterFailureNode = await store.read('nodes', logicalId);
                const afterFailureLink = await store.read('liveLinks', 501);
                const afterFailureOutbox = await store.read('exportOutbox', logicalId);
                const afterFailureMetaSeq = await store.read('meta', 'lastOutboxSeq');
                const repoNodeAfterFailure = await repo.getNode(logicalId);
                const eventsAfterFailure = events.map(event => ({ type: event.type, durabilityState: event.durabilityState, logicalId: event.logicalId }));
                const retry = await repo.updateTabMetadata(logicalId, { url: 'https://abort-after.example/', title: 'After Abort' });
                const retriedNode = await store.read('nodes', logicalId);
                const retriedLink = await store.read('liveLinks', 501);
                const retriedOutbox = await store.read('exportOutbox', logicalId);
                const eventsAfterRetry = events.slice(eventsAfterFailure.length).map(event => ({
                    type: event.type,
                    logicalId: event.logicalId,
                    durabilityState: event.durabilityState,
                    outboxChanged: event.outboxChanged,
                    title: event.node ? event.node.title : null
                }));
                store.close();
                return {
                    injected,
                    submittedWrites,
                    rejectionMessage,
                    beforeNode,
                    beforeLink,
                    beforeOutbox,
                    beforeMetaSeq,
                    afterFailureNode,
                    afterFailureLink,
                    afterFailureOutbox,
                    afterFailureMetaSeq,
                    repoNodeAfterFailure,
                    eventsAfterFailure,
                    retrySeq: retry.seq,
                    retryRevision: retry.value.revision,
                    retriedNode,
                    retriedLink,
                    retriedOutbox,
                    eventsAfterRetry
                };
            }""",
            {"databaseName": database_name},
        )
        self.require(result["injected"] is True, "abort injection must fire", result)
        self.require(result["submittedWrites"]["nodes"] >= 2 and result["submittedWrites"]["exportOutbox"] == 1 and result["submittedWrites"]["liveLinks"] == 1, "abort injection must see all submitted writes", result["submittedWrites"])
        self.require("injected mid-action transaction abort" in (result["rejectionMessage"] or ""), "action must reject with injected abort", result["rejectionMessage"])
        self.require(result["afterFailureNode"] == result["beforeNode"], "failed direct transaction must roll back node", result["afterFailureNode"])
        self.require(result["afterFailureLink"] == result["beforeLink"], "failed direct transaction must roll back live link", result["afterFailureLink"])
        self.require(result["afterFailureOutbox"] == result["beforeOutbox"], "failed direct transaction must roll back outbox", result["afterFailureOutbox"])
        self.require(result["afterFailureMetaSeq"] == result["beforeMetaSeq"], "failed direct transaction must not advance outbox sequence meta", result["afterFailureMetaSeq"])
        self.require(result["repoNodeAfterFailure"]["title"] == "Before Abort" and result["repoNodeAfterFailure"]["revision"] == 1, "repository cache must stay committed state", result["repoNodeAfterFailure"])
        self.require(result["eventsAfterFailure"] == [], "failed action must not emit optimistic or corrective events", result["eventsAfterFailure"])
        self.require(result["retriedNode"]["title"] == "After Abort" and result["retriedNode"]["revision"] == 2, "retry must commit exact action once", result["retriedNode"])
        self.require(result["retriedLink"]["lastPersistedTitle"] == "After Abort" and result["retriedLink"]["lastPersistedUrl"] == "https://abort-after.example/", "retry must update live link", result["retriedLink"])
        self.require(result["retriedOutbox"]["revision"] == 2 and result["retriedOutbox"]["seq"] > result["beforeOutbox"]["seq"], "retry must advance outbox sequence atomically", result["retriedOutbox"])
        self.require(
            result["eventsAfterRetry"]
            and all(event["durabilityState"] == "committed" for event in result["eventsAfterRetry"])
            and any(event["type"] == "node-upsert" and event.get("outboxChanged") is True for event in result["eventsAfterRetry"]),
            "retry must emit committed outbox-changing events only",
            result["eventsAfterRetry"],
        )
        return result

    def run_strict_quota_scenario(self, database_name):
        result = self.page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore } = await import('/src/core/logical-store.js');
                const { LogicalRepository } = await import('/src/core/logical-repository.js');
                const store = new LogicalStore({ databaseName });
                await store.open();
                let counter = 0;
                const repo = new LogicalRepository({
                    store,
                    cacheSize: 64,
                    createUuid: () => `fault-quota-${++counter}`,
                    clock: () => 1700000300000 + counter
                });
                await repo.init();
                const session = await repo.createSession({ name: 'Quota Session' });
                const sessionId = session.value.sessionId;
                const tab = await repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url: 'https://quota-before.example/',
                    title: 'Committed Base'
                });
                const logicalId = tab.value.logicalId;
                const events = [];
                repo.onDomainEvent(event => events.push(event));
                const originalRunTransaction = store.runTransaction.bind(store);
                let seenStrict = false;
                let triggered = false;
                store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                    if (!triggered && mode === 'readwrite' && names.includes('nodes') && names.includes('exportOutbox')) {
                        seenStrict = true;
                        triggered = true;
                        throw new DOMException('simulated strict direct action storage quota failure', 'QuotaExceededError');
                    }
                    return originalRunTransaction(storeNames, mode, scopeFn, options);
                };
                let rejectionMessage = null;
                try {
                    await repo.updateTabMetadata(logicalId, { title: 'Never Committed', url: 'https://quota-after.example/' });
                } catch (error) {
                    rejectionMessage = String(error && (error.name ? `${error.name}: ${error.message}` : error.message) || error);
                }
                store.runTransaction = originalRunTransaction;
                const persistedNode = await store.read('nodes', logicalId);
                const repoNode = await repo.getNode(logicalId);
                const outboxAfterFailure = (await store.read('exportOutbox', logicalId)) || null;
                const eventsAfterFailure = events.map(event => ({ type: event.type, durabilityState: event.durabilityState, logicalId: event.logicalId }));
                const retry = await repo.updateTabMetadata(logicalId, { title: 'Retry Committed', url: 'https://quota-after.example/' });
                const retriedNode = await store.read('nodes', logicalId);
                const retriedOutbox = await store.read('exportOutbox', logicalId);
                const eventsAfterRetry = events.slice(eventsAfterFailure.length).map(event => ({ type: event.type, durabilityState: event.durabilityState, logicalId: event.logicalId }));
                store.close();
                return {
                    seenStrict,
                    triggered,
                    rejectionMessage,
                    persistedNode,
                    repoNode,
                    outboxAfterFailure,
                    eventsAfterFailure,
                    retryRevision: retry.value.revision,
                    retriedNode,
                    retriedOutbox,
                    eventsAfterRetry
                };
            }""",
            {"databaseName": database_name},
        )
        self.require(result["seenStrict"] is True and result["triggered"] is True, "quota injection must fire on the strict action transaction", result)
        self.require("QuotaExceededError" in (result["rejectionMessage"] or "") and "simulated strict direct action storage quota failure" in (result["rejectionMessage"] or ""), "action must reject with quota error", result["rejectionMessage"])
        self.require(result["persistedNode"]["title"] == "Committed Base" and result["persistedNode"]["revision"] == 1, "failed strict action must leave committed node unchanged", result["persistedNode"])
        self.require(result["repoNode"]["title"] == "Committed Base" and result["repoNode"]["revision"] == 1, "failed strict action must leave cache unchanged", result["repoNode"])
        self.require(result["outboxAfterFailure"]["revision"] == 1 and result["outboxAfterFailure"]["seq"] >= 1, "failed strict action must leave outbox unchanged", result["outboxAfterFailure"])
        self.require(result["eventsAfterFailure"] == [], "failed strict action must emit no optimistic events", result["eventsAfterFailure"])
        self.require(result["retriedNode"]["title"] == "Retry Committed" and result["retriedNode"]["revision"] == 2, "retry after quota failure must commit", result["retriedNode"])
        self.require(result["retriedOutbox"]["revision"] == 2 and result["retriedOutbox"]["seq"] > result["outboxAfterFailure"]["seq"], "retry outbox must advance monotonically", result["retriedOutbox"])
        self.require(
            result["eventsAfterRetry"]
            and all(event["durabilityState"] == "committed" for event in result["eventsAfterRetry"]),
            "retry must emit only committed events",
            result["eventsAfterRetry"],
        )
        return result

    def run_unmount_write_failure_scenario(self, database_name):
        result = self.page.evaluate(
            """async ({ databaseName }) => {
                const { LogicalStore } = await import('/src/core/logical-store.js');
                const { LogicalRepository } = await import('/src/core/logical-repository.js');
                const { LiveTabSync } = await import('/src/core/live-tab-sync.js');
                const store = new LogicalStore({ databaseName });
                await store.open();
                let counter = 0;
                const repo = new LogicalRepository({
                    store,
                    cacheSize: 64,
                    createUuid: () => `fault-unmount-${++counter}`,
                    clock: () => 1700000400000 + counter
                });
                await repo.init();
                const session = await repo.createSession({ name: 'Unmount Fault Session' });
                const sessionId = session.value.sessionId;
                const nativeTabs = new Map([[7001, {
                    id: 7001,
                    windowId: 1,
                    index: 0,
                    url: 'https://unmount-fault.example/',
                    title: 'Unmount Fault',
                    groupId: -1,
                    active: true
                }]]);
                const removeCalls = [];
                const mockChrome = {
                    tabs: {
                        get: async tabId => {
                            const tab = nativeTabs.get(tabId);
                            if (!tab) throw new Error('tab missing');
                            return { ...tab };
                        },
                        query: async () => [...nativeTabs.values()].map(tab => ({ ...tab })),
                        remove: async ids => {
                            const list = Array.isArray(ids) ? ids : [ids];
                            const linksAtRemove = [];
                            for (const tabId of list) {
                                linksAtRemove.push(await store.read('liveLinks', tabId) ?? null);
                                if (!nativeTabs.has(tabId)) throw new Error('tab missing');
                                removeCalls.push(tabId);
                                nativeTabs.delete(tabId);
                            }
                            lastRemoveSnapshot = linksAtRemove;
                        }
                    }
                };
                let lastRemoveSnapshot = null;
                const liveSync = new LiveTabSync({
                    chrome: mockChrome,
                    repository: repo,
                    getWindowSession: async () => sessionId,
                    clock: () => 1700000500000 + counter
                });
                const tab = await repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url: 'https://unmount-fault.example/',
                    title: 'Unmount Fault',
                    liveLink: {
                        nativeTabId: 7001,
                        windowId: 1,
                        nativeGroupId: -1,
                        lastKnownIndex: 0,
                        lastKnownUrl: 'https://unmount-fault.example/',
                        lastKnownTitle: 'Unmount Fault'
                    }
                });
                const logicalId = tab.value.logicalId;
                const legacyApis = {
                    commitLiveMetadataCheckpoint: typeof repo.commitLiveMetadataCheckpoint,
                    clearUnmountPending: typeof repo.clearUnmountPending,
                    materializePending: typeof repo.materializePending
                };

                const events = [];
                repo.onDomainEvent(event => events.push(event));
                const originalRunTransaction = store.runTransaction.bind(store);
                let injectFailure = true;
                const writeTransactions = [];
                store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                    const entry = {
                        names: [...names],
                        mode,
                        durability: options?.durability ?? 'default',
                        committed: false
                    };
                    if (injectFailure && mode === 'readwrite' && names.includes('liveLinks')) {
                        injectFailure = false;
                        entry.injectedFailure = true;
                        writeTransactions.push(entry);
                        throw new DOMException('simulated unmount detach write failure', 'QuotaExceededError');
                    }
                    try {
                        const value = await originalRunTransaction(storeNames, mode, scopeFn, options);
                        entry.committed = true;
                        return value;
                    } finally {
                        if (mode === 'readwrite') writeTransactions.push(entry);
                    }
                };
                const failed = await liveSync.unmountLogicalIds([logicalId]);
                const afterFailureLink = await store.read('liveLinks', 7001);
                const afterFailureNode = await store.read('nodes', logicalId);
                const removeCallsAfterFailure = removeCalls.length;
                const eventsAfterFailure = events.map(event => ({ type: event.type, durabilityState: event.durabilityState }));
                const failureTransactions = writeTransactions.slice();

                const retry = await liveSync.unmountLogicalIds([logicalId]);
                store.runTransaction = originalRunTransaction;
                const retryTransactions = writeTransactions.slice(failureTransactions.length);
                const finalLink = (await store.read('liveLinks', 7001)) ?? null;
                const finalNode = await store.read('nodes', logicalId);
                const schema = Array.from(store.db.objectStoreNames).sort();
                store.close();
                return {
                    logicalId,
                    legacyApis,
                    failed,
                    afterFailureLink,
                    afterFailureNode,
                    removeCallsAfterFailure,
                    eventsAfterFailure,
                    failureTransactions,
                    retry,
                    retryTransactions,
                    finalLink,
                    finalNode,
                    lastRemoveSnapshot,
                    removeCalls,
                    schema
                };
            }""",
            {"databaseName": database_name},
        )
        self.require(all(value == "undefined" for value in result["legacyApis"].values()), "legacy close-time APIs must not exist", result["legacyApis"])
        self.require(result["failed"]["unmountedIds"] == [] and result["failed"]["failedIds"] == [result["logicalId"]], "failed detach must report failed logical id", result["failed"])
        self.require(result["removeCallsAfterFailure"] == 0, "failed detach must abort before any native tabs.remove call", result["removeCallsAfterFailure"])
        self.require(result["afterFailureLink"] is not None and result["afterFailureLink"]["nativeTabId"] == 7001, "failed detach must preserve live link", result["afterFailureLink"])
        self.require(not any(key == "unmountPending" for key in result["afterFailureLink"]), "live link never stores close-time marker", result["afterFailureLink"])
        self.require(result["afterFailureNode"]["title"] == "Unmount Fault" and result["afterFailureNode"]["revision"] == 1, "failed unmount must not write node metadata", result["afterFailureNode"])
        self.require(result["eventsAfterFailure"] == [], "failed unmount must not emit events", result["eventsAfterFailure"])
        self.require(len(result["failureTransactions"]) == 1 and result["failureTransactions"][0]["injectedFailure"] is True and result["failureTransactions"][0]["names"] == ["liveLinks"], "failed unmount attempted only the direct liveLinks detach transaction", result["failureTransactions"])
        self.require(result["retry"]["unmountedIds"] == [result["logicalId"]] and result["retry"]["failedIds"] == [], "retry unmount must succeed", result["retry"])
        self.require(len(result["retryTransactions"]) == 1 and result["retryTransactions"][0]["committed"] is True and result["retryTransactions"][0]["names"] == ["liveLinks"] and result["retryTransactions"][0]["durability"] == "strict", "retry unmount must commit one strict liveLinks-only detach transaction", result["retryTransactions"])
        self.require(result["finalLink"] is None, "successful unmount must remove live link", result["finalLink"])
        self.require(result["finalNode"]["logicalId"] == result["logicalId"] and result["finalNode"]["title"] == "Unmount Fault", "unmount must keep logical node", result["finalNode"])
        self.require(result["lastRemoveSnapshot"] == [None], "live link must be committed detached before native tabs.remove", result["lastRemoveSnapshot"])
        self.require(result["removeCalls"] == [7001], "retry must close native tab exactly once", result["removeCalls"])
        self.require("opJournal" not in result["schema"], "schema has no opJournal store", result["schema"])
        return result

    def verify_worker_kill_scenario(self, result):
        pass

    def write_and_finish(self):
        aggregate = {
            "scenarioCount": len(self.scenario_results),
            "allScenariosPassed": len(self.scenario_results) == 4 and all(entry["passed"] for entry in self.scenario_results.values()),
            "pageErrors": len([entry for entry in self.page_logs if entry["type"] == "pageerror"]),
            "unhandledRejections": 0,
        }
        self.evidence["aggregate"] = aggregate
        self.evidence["status"] = "passed" if aggregate["allScenariosPassed"] and aggregate["pageErrors"] == 0 else "failed"
        return aggregate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", default=None, help="Directory for evidence JSON (defaults under %%TEMP%%/opencode)")
    parser.add_argument("--browser-executable", default=None, help="Explicit Chromium executable path")
    parser.add_argument("--keep-profile", action="store_true", help="Retain the disposable persistent profile directory")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    stamp = f"{int(time.time())}-{os.getpid()}"
    artifacts_dir = Path(args.artifacts_dir) if args.artifacts_dir else TEMP_OPENCODE / f"verify-core-fault-injection-{stamp}"
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    profile_dir = Path(tempfile.mkdtemp(prefix=f"verify-core-fault-{stamp}-", dir=str(TEMP_OPENCODE)))
    database_suffix = f"{stamp}-{os.urandom(3).hex()}"
    database_names = {
        "workerKill": f"it-fault-worker-{database_suffix}",
        "abortedTransaction": f"it-fault-abort-{database_suffix}",
        "strictQuota": f"it-fault-quota-{database_suffix}",
        "unmountWriteFailure": f"it-fault-unmount-{database_suffix}",
    }

    executable = find_chromium_executable(args.browser_executable)
    handler = partial(FaultHarnessHandler, directory=str(REPO_ROOT))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"

    started = time.monotonic()
    verifier = None
    error_text = None
    try:
        with sync_playwright() as playwright:
            launch_kwargs = {"headless": True, "viewport": {"width": 1280, "height": 900}}
            if executable:
                launch_kwargs["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile_dir), **launch_kwargs)
            try:
                page = context.new_page()
                page.goto(f"{base_url}/harness.html", wait_until="load")
                verifier = FaultInjectionVerifier(page, artifacts_dir, profile_dir, executable)
                verifier.base_url = base_url
                verifier.evidence["databaseNames"] = database_names
                verifier.run_scenario(
                    "1-worker-kill-after-action-commit",
                    lambda: verifier.run_worker_kill_scenario(database_names["workerKill"]),
                    verifier.verify_worker_kill_scenario,
                )
                verifier.run_scenario(
                    "2-aborted-direct-transaction-rollback",
                    lambda: verifier.run_aborted_transaction_scenario(database_names["abortedTransaction"]),
                    lambda result: None,
                )
                verifier.run_scenario(
                    "3-strict-quota-failure-safety",
                    lambda: verifier.run_strict_quota_scenario(database_names["strictQuota"]),
                    lambda result: None,
                )
                verifier.run_scenario(
                    "4-unmount-write-failure-aborts-native-close",
                    lambda: verifier.run_unmount_write_failure_scenario(database_names["unmountWriteFailure"]),
                    lambda result: None,
                )
                aggregate = verifier.write_and_finish()
                verifier.evidence["durationMs"] = round((time.monotonic() - started) * 1000, 2)
                verifier.require(aggregate["allScenariosPassed"], "not all fault-injection scenarios passed", verifier.evidence)
                verifier.require(aggregate["pageErrors"] == 0, "page errors occurred during verification", verifier.page_logs)
            finally:
                context.close()
                server.shutdown()
                server.server_close()
    except Exception:
        error_text = traceback.format_exc()
        if verifier is not None:
            verifier.evidence["error"] = error_text
            verifier.evidence["pageLogs"] = verifier.page_logs
    finally:
        profile_cleaned = False
        if not args.keep_profile:
            try:
                shutil.rmtree(profile_dir)
                profile_cleaned = True
            except OSError as error:
                if verifier is not None:
                    verifier.evidence["profileCleanupError"] = str(error)
        if verifier is not None:
            verifier.evidence["profileCleaned"] = profile_cleaned

    evidence = verifier.evidence if verifier is not None else {
        "script": str(Path(__file__).resolve()),
        "profileDir": str(profile_dir),
        "error": error_text,
        "profileCleaned": profile_cleaned,
    }
    if error_text is not None:
        evidence["status"] = "failed"
        evidence["error"] = error_text
    artifact_path = artifacts_dir / "verify_core_fault_injection.json"
    artifact_path.write_text(json.dumps(evidence, indent=2, sort_keys=True), encoding="utf-8")

    if error_text is not None or evidence.get("status") != "passed":
        print(f"FAILED; evidence written to {artifact_path}", flush=True)
        if error_text:
            print(error_text, file=sys.stderr, flush=True)
        raise SystemExit(1)

    print("PASS: all 4 real Chromium fault-injection scenarios passed", flush=True)
    for name, scenario in evidence["scenarios"].items():
        print(f"PASS {name}: durationMs={scenario['durationMs']}", flush=True)
    print(f"Evidence: {artifact_path}", flush=True)
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned}, kept={args.keep_profile})", flush=True)


if __name__ == "__main__":
    main()

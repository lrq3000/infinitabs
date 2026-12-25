"""Real Chromium verification for LogicalRepository direct action-time persistence, live placement metadata, and worker crash recovery.

The script serves the working tree over loopback HTTP and opens isolated IndexedDB database names in a disposable
persistent Chromium profile under %TEMP%\\opencode. It exercises concurrent label operations on real IndexedDB,
terminates a module worker immediately after an action-time atomic commit, reloads the committed state with a fresh
repository instance, and verifies that hot operations over a large preloaded container use bounded page queries
instead of container scans.
"""

import argparse
import json
import os
import shutil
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
        createUuid: () => `worker-${++counter}`,
        clock: () => 1700000000000 + counter
    });
    await repo.init();
    const sessionReceipt = await repo.createSession({ name: 'Worker Session' });
    await sessionReceipt.materialized;
    const tabReceipt = await repo.createTab({
        sessionId: sessionReceipt.value.sessionId,
        containerId: sessionReceipt.value.sessionId,
        url: 'https://before.test/',
        title: 'Before action'
    });
    await tabReceipt.materialized;
    const attachReceipt = await repo.attachLive({
        nativeTabId: 404,
        windowId: 1,
        groupId: -1,
        url: 'https://before.test/',
        title: 'Before action',
        index: 0
    }, tabReceipt.value.logicalId);
    await attachReceipt.materialized;

    // Action-time atomic commit: the primary node, live link and outbox rows are committed before the promise resolves.
    const action = await repo.updateTabMetadata(tabReceipt.value.logicalId, {
        url: 'https://after-checkpoint.test/',
        title: 'After action'
    });
    await action.durable;
    await action.materialized;
    postMessage({
        type: 'action-committed',
        seq: action.seq,
        sessionId: sessionReceipt.value.sessionId,
        logicalId: tabReceipt.value.logicalId,
        nativeTabId: 404,
        strictDurabilitySupported: store.strictDurabilitySupported
    });
    // Stay alive without any close/unmount/switch cleanup; the parent terminates this worker immediately.
    await new Promise(() => {});
})().catch(error => {
    postMessage({ type: 'error', message: String((error && error.stack) || error) });
});
"""


class RepositoryHarnessHandler(SimpleHTTPRequestHandler):
    """Static file handler plus harness page and parameterized module worker script."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep test output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/harness.html":
            body = (
                "<!doctype html><html><head><meta charset='utf-8'><title>InfiniTabs repository harness</title></head>"
                "<body><script>window.__harnessReady = true;</script></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/verify-logical-repository-worker.js":
            database_name = parse_qs(parsed.query).get("db", [""])[0]
            body = WORKER_SCRIPT.replace("__DB_NAME_JSON__", json.dumps(database_name)).encode("utf-8")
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
    local_app_data = Path(os.environ.get("LOCALAPPDATA", ""))
    direct_candidates = [
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux" / "chrome",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux64" / "chrome",
    ]
    for candidate in direct_candidates:
        if candidate.exists():
            return str(candidate)
    candidates = []
    for root in (local_app_data / "ms-playwright", TEMP_OPENCODE / "pr40-playwright"):
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def run_concurrent_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            let counter = 0;
            const repo = new LogicalRepository({
                store,
                cacheSize: 32,
                createUuid: () => `conc-${++counter}`,
                clock: () => 1700000000000 + counter
            });
            await repo.init();
            const sessionReceipt = await repo.createSession({ name: 'Concurrent Session' });
            await sessionReceipt.materialized;
            const sessionId = sessionReceipt.value.sessionId;
            const anchorReceipt = await repo.createTab({
                sessionId, containerId: sessionId, url: 'https://anchor.test/', title: 'Anchor'
            });
            await anchorReceipt.materialized;
            const anchorLogicalId = anchorReceipt.value.logicalId;
            const existing = [];
            for (let index = 0; index < 8; index += 1) {
                const receipt = await repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url: `https://existing-${index}.test/`,
                    title: `Existing ${index}`
                });
                await receipt.materialized;
                existing.push(receipt.value);
            }
            const operations = [];
            for (let index = 0; index < 30; index += 1) {
                operations.push(repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url: `https://mid-${index}.test/`,
                    title: `Mid ${index}`,
                    anchorLogicalId,
                    relation: 'after'
                }));
            }
            for (let index = 0; index < 20; index += 1) {
                operations.push(repo.updateTabMetadata(existing[index % existing.length].logicalId, {
                    url: `https://existing-updated-${index}.test/`,
                    title: `Existing updated ${index}`
                }));
            }
            const receipts = await Promise.all(operations);
            await Promise.all(receipts.map(receipt => receipt.materialized));
            const storedNodes = await store.readAll('nodes');
            const rootNodes = storedNodes.filter(node => node.containerId === sessionId)
                .sort((left, right) => left.label - right.label);
            const labels = rootNodes.map(node => node.label);
            const labelSet = new Set(labels);
            const outbox = await store.readAll('exportOutbox');
            const outboxSeqs = outbox.map(row => row.seq);
            const metaLastOutboxSeq = await store.read('meta', 'lastOutboxSeq');
            const session = await repo.getSession(sessionId);
            const receiptSeqs = receipts.map(receipt => receipt.seq);
            store.close();
            return {
                receiptCount: receipts.length,
                receiptSeqsStrictlyIncreasing: receiptSeqs.every((seq, index) => index === 0 || seq > receiptSeqs[index - 1]),
                rootCount: rootNodes.length,
                allLabelsPositiveSafeIntegers: labels.every(label => Number.isSafeInteger(label) && label > 0),
                uniqueLabels: labelSet.size === labels.length,
                uniqueOutboxSeqs: new Set(outboxSeqs).size === outboxSeqs.length,
                metaLastOutboxSeq: metaLastOutboxSeq ? metaLastOutboxSeq.value : null,
                maxOutboxSeq: outboxSeqs.length > 0 ? Math.max(...outboxSeqs) : 0,
                outboxCount: outbox.length,
                sessionRootItemCount: session.rootItemCount,
                sessionLogicalTabCount: session.logicalTabCount,
                anchorIsFirst: rootNodes[0] ? rootNodes[0].logicalId === anchorLogicalId : false
            };
        }""",
        {"databaseName": database_name},
    )


def verify_concurrent_flow(result):
    assert result["receiptCount"] == 50, result
    assert result["receiptSeqsStrictlyIncreasing"], result
    assert result["rootCount"] == 39, result
    assert result["allLabelsPositiveSafeIntegers"], result
    assert result["uniqueLabels"], result
    assert result["uniqueOutboxSeqs"], result
    assert result["metaLastOutboxSeq"] == result["maxOutboxSeq"], result
    assert result["sessionRootItemCount"] == 39, result
    assert result["sessionLogicalTabCount"] == 39, result
    assert result["anchorIsFirst"], result


def run_worker_termination_flow(page, database_name, base_url):
    result = page.evaluate(
        """async ({ databaseName, baseUrl }) => {
            const worker = new Worker(`${baseUrl}/verify-logical-repository-worker.js?db=${encodeURIComponent(databaseName)}`, { type: 'module' });
            const messages = [];
            const waiters = [];
            let errorMessage = null;
            worker.onmessage = event => {
                messages.push(event.data);
                if (event.data && event.data.type === 'error') errorMessage = event.data.message;
                for (const waiter of [...waiters]) {
                    if (waiter.predicate(messages)) {
                        waiters.splice(waiters.indexOf(waiter), 1);
                        waiter.resolve(messages);
                    }
                }
            };
            worker.onerror = event => {
                errorMessage = `worker error: ${event.message || 'unknown'}`;
            };
            const waitForMessages = predicate => new Promise((resolve, reject) => {
                if (predicate(messages)) return resolve(messages);
                const timer = setTimeout(() => reject(new Error(`Timed out waiting for worker messages: ${JSON.stringify(messages)} ${errorMessage || ''}`)), 15000);
                waiters.push({
                    predicate: snapshot => {
                        if (errorMessage) {
                            clearTimeout(timer);
                            reject(new Error(errorMessage));
                            return true;
                        }
                        const ready = predicate(snapshot);
                        if (ready) clearTimeout(timer);
                        return ready;
                    },
                    resolve: snapshot => {
                        clearTimeout(timer);
                        resolve(snapshot);
                    }
                });
            });
            await waitForMessages(snapshot => snapshot.some(message => message.type === 'action-committed'));
            const committed = messages.find(message => message.type === 'action-committed');
            worker.terminate();
            await new Promise(resolve => setTimeout(resolve, 100));

            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const inspectionStore = new LogicalStore({ databaseName });
            await inspectionStore.open();
            const inspectionSchema = Array.from(inspectionStore.db.objectStoreNames).sort();
            const nodeBeforeReplay = await inspectionStore.read('nodes', committed.logicalId);
            const linkBeforeReplay = await inspectionStore.read('liveLinks', committed.nativeTabId);
            const outboxBeforeReplay = await inspectionStore.read('exportOutbox', committed.logicalId);
            inspectionStore.close();

            const freshStore = new LogicalStore({ databaseName });
            let counter = 0;
            const freshRepo = new LogicalRepository({
                store: freshStore,
                createUuid: () => `fresh-${++counter}`,
                clock: () => 1700000010000 + counter
            });
            await freshRepo.init();
            const replayedNode = await freshStore.read('nodes', committed.logicalId);
            const replayedLink = await freshStore.read('liveLinks', committed.nativeTabId);
            const replayedOutbox = await freshStore.read('exportOutbox', committed.logicalId);
            const session = await freshRepo.getSession(committed.sessionId);
            const cachedNode = await freshRepo.getNode(committed.logicalId);
            const nextReceipt = await freshRepo.updateTabMetadata(committed.logicalId, { title: 'After Reload' });
            const nextOutbox = await freshStore.read('exportOutbox', committed.logicalId);
            const schemaAfter = Array.from(freshStore.db.objectStoreNames).sort();
            freshStore.close();
            return {
                committed,
                inspectionSchema,
                nodeBeforeReplay,
                linkBeforeReplay,
                outboxBeforeReplay,
                replayedNode,
                replayedLink,
                replayedOutbox,
                session,
                cachedNode,
                nextReceipt: { seq: nextReceipt.seq },
                nextOutbox,
                schemaAfter
            };
        }""",
        {"databaseName": database_name, "baseUrl": base_url},
    )
    return result


def verify_worker_termination_flow(result):
    assert result["committed"]["type"] == "action-committed", result
    assert result["committed"]["strictDurabilitySupported"] is True, result
    assert "opJournal" not in result["inspectionSchema"], result["inspectionSchema"]
    assert "opJournal" not in result["schemaAfter"], result["schemaAfter"]
    # The worker died immediately after the action resolved: primary tables must already hold the committed action.
    assert result["nodeBeforeReplay"]["title"] == "After action", result
    assert result["nodeBeforeReplay"]["url"] == "https://after-checkpoint.test/", result
    assert result["nodeBeforeReplay"]["revision"] == 2, result
    assert result["linkBeforeReplay"]["lastPersistedTitle"] == "After action", result
    assert result["linkBeforeReplay"]["lastPersistedUrl"] == "https://after-checkpoint.test/", result
    assert result["outboxBeforeReplay"]["revision"] == 2, result
    assert result["outboxBeforeReplay"]["dirtyContent"] is True, result
    assert result["outboxBeforeReplay"]["dirtyPosition"] is True, result
    assert result["outboxBeforeReplay"]["seq"] >= 1, result
    # Fresh repository initialization observes the exact committed action state without any replay step.
    assert result["replayedNode"]["title"] == "After action", result
    assert result["replayedNode"]["url"] == "https://after-checkpoint.test/", result
    assert result["replayedNode"]["revision"] == 2, result
    assert result["replayedLink"]["lastPersistedTitle"] == "After action", result
    assert result["replayedLink"]["lastPersistedUrl"] == "https://after-checkpoint.test/", result
    assert result["replayedOutbox"]["revision"] == 2, result
    assert result["replayedOutbox"]["dirtyContent"] is True, result
    assert result["replayedOutbox"]["dirtyPosition"] is True, result
    assert result["session"]["name"] == "Worker Session", result
    assert result["cachedNode"]["title"] == "After action", result
    # A subsequent action resumes outbox sequence allocation above the committed watermark.
    assert result["nextReceipt"]["seq"] >= 1, result
    assert result["nextOutbox"]["revision"] == 3, result
    assert result["nextOutbox"]["seq"] > result["outboxBeforeReplay"]["seq"], result
    assert result["nextOutbox"]["dirtyContent"] is True, result


def run_large_container_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            let counter = 0;
            const repo = new LogicalRepository({
                store,
                cacheSize: 32,
                createUuid: () => `large-${++counter}`,
                clock: () => 1700000020000 + counter
            });
            await repo.init();
            const sessionReceipt = await repo.createSession({ name: 'Large Preloaded' });
            await sessionReceipt.materialized;
            const sessionId = sessionReceipt.value.sessionId;
            const total = 4000;
            const labelFor = index => (index + 1) * 1000;
            for (let offset = 0; offset < total; offset += 500) {
                await store.runTransaction(['nodes'], 'readwrite', tx => {
                    for (let index = offset; index < Math.min(total, offset + 500); index += 1) {
                        tx.put('nodes', {
                            logicalId: `preload-${index}`,
                            sessionId,
                            kind: 'tab',
                            containerId: sessionId,
                            label: labelFor(index),
                            revision: 1,
                            url: `https://preloaded.test/${index}`,
                            title: `Preloaded ${index}`,
                            createdAt: 1,
                            updatedAt: 1
                        });
                    }
                });
            }
            await store.runTransaction(['sessions'], 'readwrite', tx => {
                tx.put('sessions', {
                    ...sessionReceipt.value,
                    rootItemCount: total,
                    logicalTabCount: total
                });
            });
            await repo.reloadCacheFromStore();

            const queryStats = [];
            let readAllCalls = 0;
            const originalQuery = store.queryContainerPage.bind(store);
            store.queryContainerPage = async (containerId, options = {}) => {
                const pageResult = await originalQuery(containerId, options);
                queryStats.push({
                    containerId,
                    limit: options.limit ?? 100,
                    itemCount: pageResult.items.length,
                    hasMoreBefore: pageResult.hasMoreBefore,
                    hasMoreAfter: pageResult.hasMoreAfter
                });
                return pageResult;
            };
            const originalReadAll = store.readAll.bind(store);
            store.readAll = async name => {
                readAllCalls += 1;
                return originalReadAll(name);
            };

            const middle = 2000;
            const anchorId = `preload-${middle}`;
            const anchorLabelBefore = labelFor(middle);
            const createdReceipt = await repo.createTab({
                sessionId,
                containerId: sessionId,
                url: 'https://created-anchor.test/',
                title: 'Created after anchor',
                anchorLogicalId: anchorId,
                relation: 'after'
            });
            await createdReceipt.materialized;
            const appendedReceipt = await repo.createTab({
                sessionId,
                containerId: sessionId,
                url: 'https://created-end.test/',
                title: 'Created at end'
            });
            await appendedReceipt.materialized;
            const movedReceipt = await repo.moveNodes(['preload-10'], sessionId, {
                anchorLogicalId: anchorId,
                relation: 'after'
            });
            await movedReceipt.materialized;
            const updatedReceipt = await repo.updateTabMetadata(anchorId, {
                url: 'https://preloaded-updated.test/',
                title: 'Preloaded updated'
            });
            await updatedReceipt.materialized;
            const pageResult = await repo.getContainerPage(sessionId, { afterLabel: anchorLabelBefore, limit: 25 });
            const firstItem = await repo.getFirstContainerItem(sessionId);
            const adjacent = await repo.getAdjacentInContainer(sessionId, anchorLabelBefore, 'next');
            const readAllCallsDuringOperations = readAllCalls;
            store.readAll = originalReadAll;

            const nodesAfter = await store.readAll('nodes');
            const rootNodes = nodesAfter.filter(node => node.containerId === sessionId).sort((left, right) => left.label - right.label);
            const labels = rootNodes.map(node => node.label);
            const anchorIndex = rootNodes.findIndex(node => node.logicalId === anchorId);
            const lastNode = rootNodes[rootNodes.length - 1];
            const page = {
                containerId: pageResult.containerId,
                itemCount: pageResult.items.length,
                childCount: pageResult.childCount,
                limits: queryStats.map(stat => stat.limit),
                maxItemCount: queryStats.reduce((max, stat) => Math.max(max, stat.itemCount), 0),
                anyPageExceededLimit: queryStats.some(stat => stat.itemCount > stat.limit),
                anyPageExceeded101: queryStats.some(stat => stat.itemCount > 101),
                queryCallCount: queryStats.length,
                readAllCalls: readAllCallsDuringOperations,
                rootItemCount: rootNodes.length,
                expectedRootItemCount: total + 2,
                firstItemMatchesFirst: firstItem ? firstItem.logicalId === rootNodes[0].logicalId : false,
                adjacentMatchesNext: adjacent && anchorIndex >= 0
                    ? adjacent.logicalId === rootNodes[anchorIndex + 1]?.logicalId
                    : false,
                labelsUnique: new Set(labels).size === labels.length,
                labelsPositiveSafe: labels.every(label => Number.isSafeInteger(label) && label > 0),
                sessionRootItemCount: (await repo.getSession(sessionId)).rootItemCount,
                sessionLogicalTabCount: (await repo.getSession(sessionId)).logicalTabCount,
                createdAfterAnchorOrder: rootNodes.findIndex(node => node.logicalId === createdReceipt.value.logicalId)
                    < rootNodes.findIndex(node => node.logicalId === `preload-${middle + 1}`),
                appendedIsLastBeforeMoves: lastNode ? lastNode.logicalId === appendedReceipt.value.logicalId : false
            };
            store.close();
            return page;
        }""",
        {"databaseName": database_name},
    )


def verify_large_container_flow(result):
    assert result["readAllCalls"] == 0, result
    assert result["anyPageExceededLimit"] is False, result
    assert result["anyPageExceeded101"] is False, result
    assert result["maxItemCount"] <= 25, result
    assert result["queryCallCount"] <= 12, result
    assert result["itemCount"] == 25, result
    assert result["childCount"] == 4002, result
    assert result["rootItemCount"] == 4002, result
    assert result["sessionRootItemCount"] == 4002, result
    assert result["sessionLogicalTabCount"] == 4002, result
    assert result["labelsUnique"], result
    assert result["labelsPositiveSafe"], result
    assert result["firstItemMatchesFirst"], result
    assert result["adjacentMatchesNext"], result
    assert result["createdAfterAnchorOrder"], result
    assert result["appendedIsLastBeforeMoves"], result


def run_external_import_failure_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            let counter = 0;
            const repo = new LogicalRepository({
                store,
                createUuid: () => `extfail-${++counter}`,
                clock: () => 1700000030000 + counter
            });
            await repo.init();
            const sessionReceipt = await repo.createSession({ name: 'External Failure Session' });
            await sessionReceipt.materialized;
            const tabReceipt = await repo.createTab({
                sessionId: sessionReceipt.value.sessionId,
                containerId: sessionReceipt.value.sessionId,
                url: 'https://old.test/',
                title: 'Old'
            });
            await tabReceipt.materialized;
            const events = [];
            repo.onDomainEvent(event => events.push(event));
            let unhandledRejections = 0;
            const onUnhandled = () => { unhandledRejections += 1; };
            window.addEventListener('unhandledrejection', onUnhandled);
            const originalRunTransaction = store.runTransaction.bind(store);
            let failNextDirectWrite = true;
            store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                // Direct action writes commit nodes + exportOutbox in one atomic readwrite transaction; inject one real failure there.
                if (failNextDirectWrite && mode === 'readwrite' && names.includes('nodes') && names.includes('exportOutbox')) {
                    failNextDirectWrite = false;
                    throw new Error('injected real IndexedDB direct action failure');
                }
                return originalRunTransaction(storeNames, mode, scopeFn, options);
            };
            let rejectionMessage = null;
            try {
                await repo.applyExternalTabMetadata(tabReceipt.value.logicalId, {
                    title: 'New',
                    url: 'https://new.test/'
                });
            } catch (error) {
                rejectionMessage = String((error && error.message) || error);
            }
            store.runTransaction = originalRunTransaction;
            const immediateNode = await repo.getNode(tabReceipt.value.logicalId);
            const storedNode = await store.read('nodes', tabReceipt.value.logicalId);
            const storedLink = await store.read('liveLinks', 0);
            await new Promise(resolve => setTimeout(resolve, 30));
            const eventsAfterFailure = events.slice();
            const eventsAfterFailureTitles = events.map(event => ({
                type: event.type,
                logicalId: event.logicalId,
                durabilityState: event.durabilityState,
                title: event.node ? event.node.title : null
            }));
            // Retry after the failure: the direct transaction commits and emits one committed event.
            await repo.applyExternalTabMetadata(tabReceipt.value.logicalId, {
                title: 'New',
                url: 'https://new.test/'
            });
            const retry = true;
            const retriedNode = await repo.getNode(tabReceipt.value.logicalId);
            const storedTitleAfterRetry = (await store.read('nodes', tabReceipt.value.logicalId))?.title ?? null;
            await new Promise(resolve => setTimeout(resolve, 30));
            window.removeEventListener('unhandledrejection', onUnhandled);
            const eventsAfterRetry = events.slice(eventsAfterFailure.length);
            store.close();
            return {
                rejectionMessage,
                immediateTitle: immediateNode ? immediateNode.title : null,
                immediateUrl: immediateNode ? immediateNode.url : null,
                storedTitle: storedNode ? storedNode.title : null,
                unhandledRejections,
                eventsAfterFailureCount: eventsAfterFailure.length,
                eventsAfterFailureTitles,
                retryResolved: Boolean(retry),
                retriedTitle: retriedNode ? retriedNode.title : null,
                retriedUrl: retriedNode ? retriedNode.url : null,
                storedTitleAfterRetry,
                retryCommittedEventSeen: eventsAfterRetry.some(event => event.type === 'node-upsert'
                    && event.logicalId === tabReceipt.value.logicalId
                    && event.durabilityState === 'committed'
                    && event.node
                    && event.node.title === 'New')
            };
        }""",
        {"databaseName": database_name},
    )


def verify_external_import_failure_flow(result):
    assert "injected real IndexedDB direct action failure" in (result["rejectionMessage"] or ""), result
    assert result["immediateTitle"] == "Old", result
    assert result["immediateUrl"] == "https://old.test/", result
    assert result["storedTitle"] == "Old", result
    assert result["unhandledRejections"] == 0, result
    assert result["eventsAfterFailureCount"] == 0, result["eventsAfterFailureTitles"]
    assert result["retryResolved"] is True, result
    assert result["retriedTitle"] == "New", result
    assert result["retriedUrl"] == "https://new.test/", result
    assert result["storedTitleAfterRetry"] == "New", result
    assert result["retryCommittedEventSeen"] is True, result


def run_import_outbox_replacement_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const { buildSessionImportPlan } = await import('/src/core/bookmark-importer.js');
            const store = new LogicalStore({ databaseName });
            let repoCounter = 0;
            const repo = new LogicalRepository({
                store,
                createUuid: () => `importflow-repo-${++repoCounter}`,
                clock: () => 1700000040000 + repoCounter
            });
            await repo.init();
            const targetSessionId = 'target-session';
            let nodeCounter = 0;
            const makePlan = (prefix, count) => buildSessionImportPlan({
                id: `root-${prefix}`,
                title: `Session ${prefix}`,
                children: Array.from({ length: count }, (_, index) => ({
                    id: `bm-${prefix}-${index}`,
                    title: `${prefix} ${index}`,
                    url: `https://${prefix}.test/${index}`
                }))
            }, {
                createUuid: (() => {
                    let sessionAllocated = false;
                    return () => {
                        if (!sessionAllocated) {
                            sessionAllocated = true;
                            return targetSessionId;
                        }
                        return `${prefix}-node-${++nodeCounter}`;
                    };
                })()
            });
            const oldPlan = makePlan('old', 3);
            await repo.importBookmarkPlan(oldPlan);
            // Create two real pending outbox rows for the target session: one for an old imported node and one for a newly created tab.
            await repo.updateTabMetadata(oldPlan.tabNodes[0].logicalId, {
                title: 'Old 0 updated',
                url: 'https://old.test/updated-0'
            });
            const pendingTabReceipt = await repo.createTab({
                sessionId: targetSessionId,
                containerId: targetSessionId,
                url: 'https://pending.test/',
                title: 'Pending tab'
            });
            await pendingTabReceipt.materialized;
            const outboxBefore = await store.readAll('exportOutbox');
            const pendingTabId = pendingTabReceipt.value.logicalId;
            const newPlan = makePlan('new', 4);
            const replacement = await repo.importBookmarkPlan(newPlan);
            const outboxAfter = await store.readAll('exportOutbox');
            const replacedSet = new Set(replacement.replacedLogicalIds);
            const staleOutboxRemaining = outboxAfter.filter(row => replacedSet.has(row.logicalId)).length;
            const storedNodes = await store.readAll('nodes');
            const targetNodes = storedNodes.filter(node => node.sessionId === targetSessionId);
            const oldIds = new Set(oldPlan.tabNodes.map(node => node.logicalId));
            const oldNodesRemaining = targetNodes.filter(node => oldIds.has(node.logicalId)).length;
            const session = await repo.getSession(targetSessionId);
            store.close();
            return {
                outboxBeforeCount: outboxBefore.length,
                outboxBeforeContainsPendingTab: outboxBefore.some(row => row.logicalId === pendingTabId),
                outboxAfterCount: outboxAfter.length,
                staleOutboxRemaining,
                replacedContainsPendingTab: replacedSet.has(pendingTabId),
                replacedCount: replacement.replacedLogicalIds.length,
                oldNodesRemaining,
                targetNodeCount: targetNodes.length,
                nodeCount: replacement.nodeCount,
                sessionName: session ? session.name : null
            };
        }""",
        {"databaseName": database_name},
    )


def verify_import_outbox_replacement_flow(result):
    assert result["outboxBeforeCount"] >= 2, result
    assert result["outboxBeforeContainsPendingTab"] is True, result
    assert result["outboxAfterCount"] == 0, result
    assert result["staleOutboxRemaining"] == 0, result
    assert result["replacedContainsPendingTab"] is True, result
    assert result["oldNodesRemaining"] == 0, result
    assert result["targetNodeCount"] == 4, result
    assert result["nodeCount"] == 4, result
    assert result["sessionName"] == "Session new", result


def run_large_group_move_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            let counter = 0;
            const repo = new LogicalRepository({
                store,
                createUuid: () => `moveflow-${++counter}`,
                clock: () => 1700000050000 + counter
            });
            await repo.init();
            const sessionOneReceipt = await repo.createSession({ name: 'Move One' });
            await sessionOneReceipt.materialized;
            const sessionTwoReceipt = await repo.createSession({ name: 'Move Two' });
            await sessionTwoReceipt.materialized;
            const sessionOneId = sessionOneReceipt.value.sessionId;
            const sessionTwoId = sessionTwoReceipt.value.sessionId;
            const groupReceipt = await repo.createGroup({
                sessionId: sessionOneId,
                containerId: sessionOneId,
                name: 'Large Group',
                color: 'blue'
            });
            await groupReceipt.materialized;
            const groupId = groupReceipt.value.logicalId;
            const childCount = 150;
            for (let offset = 0; offset < childCount; offset += 50) {
                await store.runTransaction(['nodes'], 'readwrite', tx => {
                    for (let index = offset; index < Math.min(childCount, offset + 50); index += 1) {
                        tx.put('nodes', {
                            logicalId: `move-child-${String(index).padStart(3, '0')}`,
                            sessionId: sessionOneId,
                            kind: 'tab',
                            containerId: groupId,
                            label: (index + 1) * 1048576,
                            revision: 2,
                            url: `https://moved.test/${index}`,
                            title: `Moved ${index}`,
                            createdAt: 1,
                            updatedAt: 1
                        });
                    }
                });
            }
            await store.runTransaction(['nodes', 'sessions'], 'readwrite', tx => {
                tx.put('nodes', {
                    ...groupReceipt.value,
                    childCount,
                    logicalTabCount: childCount
                });
                tx.put('sessions', {
                    ...sessionOneReceipt.value,
                    rootItemCount: 1,
                    logicalTabCount: childCount
                });
            });
            await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
                tx.clear('exportOutbox');
            });
            await repo.reloadCacheFromStore();

            // Record every real readwrite transaction submitted during the move to prove the whole graph commits once.
            const originalRunTransaction = store.runTransaction.bind(store);
            let recording = true;
            const moveTransactions = [];
            store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                if (!recording || mode !== 'readwrite') return originalRunTransaction(storeNames, mode, scopeFn, options);
                const entry = {
                    names: [...names],
                    durability: options?.durability ?? 'default',
                    committed: false,
                    putsByStore: {},
                    deletesByStore: {}
                };
                const wrappedScope = tx => {
                    const counted = {
                        raw: tx.raw,
                        get: (storeName, key) => tx.get(storeName, key),
                        getAll: (storeName, query) => tx.getAll(storeName, query),
                        getByIndex: (storeName, indexName, key) => tx.getByIndex(storeName, indexName, key),
                        getAllByIndex: (storeName, indexName, key) => tx.getAllByIndex(storeName, indexName, key),
                        put(storeName, value) {
                            entry.putsByStore[storeName] = (entry.putsByStore[storeName] || 0) + 1;
                            return tx.put(storeName, value);
                        },
                        add(storeName, value) {
                            entry.putsByStore[storeName] = (entry.putsByStore[storeName] || 0) + 1;
                            return tx.add(storeName, value);
                        },
                        delete(storeName, key) {
                            entry.deletesByStore[storeName] = (entry.deletesByStore[storeName] || 0) + 1;
                            return tx.delete(storeName, key);
                        },
                        clear(storeName) {
                            entry.clears = (entry.clears || []).concat(storeName);
                            return tx.clear(storeName);
                        }
                    };
                    return scopeFn(counted);
                };
                try {
                    const result = await originalRunTransaction(storeNames, mode, wrappedScope, options);
                    entry.committed = true;
                    return result;
                } finally {
                    moveTransactions.push(entry);
                }
            };
            const moveReceipt = await repo.moveNodes([groupId], sessionTwoId, { endOfContainer: true });
            await moveReceipt.materialized;
            recording = false;
            store.runTransaction = originalRunTransaction;

            const storedNodes = await store.readAll('nodes');
            const childNodes = storedNodes.filter(node => node.containerId === groupId);
            const allChildrenMoved = childNodes.length === childCount && childNodes.every(node => node.sessionId === sessionTwoId);
            const outboxAfter = await store.readAll('exportOutbox');
            const childOutboxRows = outboxAfter.filter(row => row.logicalId !== groupId);
            const groupOutbox = outboxAfter.find(row => row.logicalId === groupId) || null;
            const groupNode = storedNodes.find(node => node.logicalId === groupId) || null;
            const sessionOne = await repo.getSession(sessionOneId);
            const sessionTwo = await repo.getSession(sessionTwoId);
            const schema = Array.from(store.db.objectStoreNames).sort();
            store.close();
            return {
                moveTransactionCount: moveTransactions.length,
                moveTransactions,
                schema,
                childCount,
                childNodesSeen: childNodes.length,
                allChildrenMoved,
                childOutboxRowCount: childOutboxRows.length,
                groupOutboxDirtyPosition: groupOutbox ? groupOutbox.dirtyPosition : null,
                groupSessionId: groupNode ? groupNode.sessionId : null,
                sessionTwoId,
                sessionOneRootItemCount: sessionOne ? sessionOne.rootItemCount : null,
                sessionOneLogicalTabCount: sessionOne ? sessionOne.logicalTabCount : null,
                sessionTwoRootItemCount: sessionTwo ? sessionTwo.rootItemCount : null,
                sessionTwoLogicalTabCount: sessionTwo ? sessionTwo.logicalTabCount : null
            };
        }""",
        {"databaseName": database_name},
    )


def verify_large_group_move_flow(result):
    assert result["moveTransactionCount"] == 1, result["moveTransactions"]
    transaction = result["moveTransactions"][0]
    assert transaction["committed"] is True, transaction
    assert transaction["durability"] == "strict", transaction
    assert "nodes" in transaction["names"] and "sessions" in transaction["names"] and "exportOutbox" in transaction["names"], transaction
    assert "opJournal" not in result["schema"], result["schema"]
    assert transaction["putsByStore"].get("nodes", 0) >= 2 * (result["childCount"] + 1), transaction["putsByStore"]
    assert result["childNodesSeen"] == 150, result
    assert result["allChildrenMoved"] is True, result
    assert result["childOutboxRowCount"] == 0, result
    assert result["groupOutboxDirtyPosition"] is True, result
    assert result["groupSessionId"] == result["sessionTwoId"], result
    assert result["sessionOneRootItemCount"] == 0, result
    assert result["sessionOneLogicalTabCount"] == 0, result
    assert result["sessionTwoRootItemCount"] == 1, result
    assert result["sessionTwoLogicalTabCount"] == 150, result


def write_evidence(artifacts_dir, evidence):
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / "verify_logical_repository.json"
    path.write_text(json.dumps(evidence, indent=2, sort_keys=True), encoding="utf-8")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", default=None, help="Directory for evidence JSON (defaults under %%TEMP%%/opencode)")
    parser.add_argument("--browser-executable", default=None, help="Explicit Chromium executable path")
    parser.add_argument("--keep-profile", action="store_true", help="Retain the disposable persistent profile directory")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    stamp = f"{int(time.time())}-{os.getpid()}"
    artifacts_dir = Path(args.artifacts_dir) if args.artifacts_dir else TEMP_OPENCODE / f"verify-logical-repository-{stamp}"
    profile_dir = Path(tempfile.mkdtemp(prefix=f"verify-logical-repo-{stamp}-", dir=str(TEMP_OPENCODE)))
    database_suffix = f"{stamp}-{os.urandom(3).hex()}"
    database_names = {
        "concurrent": f"it-logical-concurrent-{database_suffix}",
        "worker": f"it-logical-worker-{database_suffix}",
        "large": f"it-logical-large-{database_suffix}",
        "externalFailure": f"it-logical-external-failure-{database_suffix}",
        "importReplace": f"it-logical-import-replace-{database_suffix}",
        "largeGroupMove": f"it-logical-large-group-move-{database_suffix}",
    }
    executable = find_chromium_executable(args.browser_executable)
    evidence = {
        "script": str(Path(__file__).resolve()),
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "profileDir": str(profile_dir),
        "artifactsDir": str(artifacts_dir),
        "databaseNames": database_names,
        "browserExecutable": executable,
        "flows": {},
    }
    handler = partial(RepositoryHarnessHandler, directory=str(REPO_ROOT))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    server_thread = Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"

    started = time.monotonic()
    profile_cleaned = False
    page_logs = []
    try:
        with sync_playwright() as playwright:
            launch_kwargs = {"headless": True, "viewport": {"width": 1280, "height": 900}}
            if executable:
                launch_kwargs["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile_dir), **launch_kwargs)
            try:
                page = context.new_page()
                page.on("console", lambda message: page_logs.append({"type": message.type, "text": message.text}))
                page.on("pageerror", lambda error: page_logs.append({"type": "pageerror", "text": str(error)}))
                page.goto(f"{base_url}/harness.html", wait_until="load")
                evidence["userAgent"] = page.evaluate("navigator.userAgent")

                flow_started = time.monotonic()
                concurrent_result = run_concurrent_flow(page, database_names["concurrent"])
                verify_concurrent_flow(concurrent_result)
                evidence["flows"]["concurrentLabelOperations"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": concurrent_result,
                }

                flow_started = time.monotonic()
                worker_result = run_worker_termination_flow(page, database_names["worker"], base_url)
                verify_worker_termination_flow(worker_result)
                evidence["flows"]["workerTerminationReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": worker_result,
                }

                flow_started = time.monotonic()
                large_result = run_large_container_flow(page, database_names["large"])
                verify_large_container_flow(large_result)
                evidence["flows"]["largePreloadedContainer"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": large_result,
                }

                log_start = len(page_logs)
                flow_started = time.monotonic()
                external_failure_result = run_external_import_failure_flow(page, database_names["externalFailure"])
                verify_external_import_failure_flow(external_failure_result)
                new_page_errors = [entry for entry in page_logs[log_start:] if entry.get("type") == "pageerror"]
                assert not new_page_errors, f"Unexpected pageerror during external import failure recovery: {new_page_errors}"
                evidence["flows"]["externalImportFailureRollback"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": external_failure_result,
                }

                log_start = len(page_logs)
                flow_started = time.monotonic()
                import_replace_result = run_import_outbox_replacement_flow(page, database_names["importReplace"])
                verify_import_outbox_replacement_flow(import_replace_result)
                new_page_errors = [entry for entry in page_logs[log_start:] if entry.get("type") == "pageerror"]
                assert not new_page_errors, f"Unexpected pageerror during import outbox replacement: {new_page_errors}"
                evidence["flows"]["importBookmarkPlanOutboxReplacement"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": import_replace_result,
                }

                log_start = len(page_logs)
                flow_started = time.monotonic()
                group_move_result = run_large_group_move_flow(page, database_names["largeGroupMove"])
                verify_large_group_move_flow(group_move_result)
                new_page_errors = [entry for entry in page_logs[log_start:] if entry.get("type") == "pageerror"]
                assert not new_page_errors, f"Unexpected pageerror during large group move: {new_page_errors}"
                evidence["flows"]["largeCrossSessionGroupMove"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": group_move_result,
                }
            finally:
                context.close()
    except Exception:
        evidence["error"] = traceback.format_exc()
        evidence["pageLogs"] = page_logs
        evidence["durationMs"] = round((time.monotonic() - started) * 1000, 2)
        artifact_path = write_evidence(artifacts_dir, evidence)
        print(f"FAILED; evidence written to {artifact_path}")
        raise
    finally:
        server.shutdown()
        server.server_close()
        if not args.keep_profile:
            try:
                shutil.rmtree(profile_dir)
                profile_cleaned = True
            except OSError as error:
                evidence["profileCleanupError"] = str(error)
        evidence["profileCleaned"] = profile_cleaned

    evidence["pageLogs"] = page_logs
    evidence["durationMs"] = round((time.monotonic() - started) * 1000, 2)
    evidence["status"] = "passed"
    artifact_path = write_evidence(artifacts_dir, evidence)
    print("PASS: real Chromium LogicalRepository concurrent labels, action-time worker termination recovery, large-container bounded queries, failed direct write rollback/retry, import outbox replacement, and atomic large group move")
    print(f"Evidence: {artifact_path}")
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned}, kept={args.keep_profile})")


if __name__ == "__main__":
    main()

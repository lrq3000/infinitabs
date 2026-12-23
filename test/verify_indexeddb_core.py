"""Real Chromium verification for the redesigned core storage schema, strict rollback, and opJournal replay.

The script serves the working tree over a loopback HTTP origin so Chromium can import the production
`src/core/*.js` ES modules directly without a test backdoor. Each scenario uses an isolated database
name inside a disposable persistent Chromium profile under %TEMP%\\opencode, proving real disk-backed
IndexedDB persistence across connections, worker termination, and page termination.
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

EXPECTED_SCHEMA = {
    "meta": {"keyPath": "key", "indexes": {}},
    "sessions": {"keyPath": "sessionId", "indexes": {}},
    "nodes": {
        "keyPath": "logicalId",
        "indexes": {
            "byContainerLabel": {"keyPath": ["containerId", "label"], "unique": True},
            "bySessionId": {"keyPath": "sessionId", "unique": False},
        },
    },
    "liveLinks": {
        "keyPath": "nativeTabId",
        "indexes": {
            "byLogicalId": {"keyPath": "logicalId", "unique": False},
            "byWindowId": {"keyPath": "windowId", "unique": False},
            "bySessionId": {"keyPath": "sessionId", "unique": False},
        },
    },
    "nativeGroupLinks": {
        "keyPath": ["windowId", "nativeGroupId"],
        "indexes": {
            "byLogicalGroupId": {"keyPath": "logicalGroupId", "unique": False},
        },
    },
    "shadowLinks": {
        "keyPath": "bookmarkId",
        "indexes": {
            "byLogicalId": {"keyPath": "logicalId", "unique": True},
            "byBaseParent": {"keyPath": "baseParentBookmarkId", "unique": False},
        },
    },
    "shadowContainers": {"keyPath": "containerId", "indexes": {}},
    "exportOutbox": {
        "keyPath": "logicalId",
        "indexes": {
            "bySeq": {"keyPath": "seq", "unique": False},
        },
    },
    "bookmarkInbox": {
        "keyPath": "key",
        "indexes": {
            "bySeq": {"keyPath": "lastSeq", "unique": False},
        },
    },
    "shadowConflicts": {"keyPath": "conflictId", "indexes": {}},
    "opJournal": {"keyPath": "seq", "indexes": {}},
}


class CoreHarnessHandler(SimpleHTTPRequestHandler):
    """Static file handler plus two dynamic same-origin endpoints for the page harness and module worker."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep test output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/harness.html":
            body = (
                "<!doctype html><html><head><meta charset='utf-8'><title>InfiniTabs core IDB harness</title></head>"
                "<body><script>window.__harnessReady = true;</script></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/verify-worker.js":
            db_name = parse_qs(parsed.query).get("db", [""])[0]
            script = WORKER_SCRIPT.replace("__DB_NAME_JSON__", json.dumps(db_name))
            body = script.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()


WORKER_SCRIPT = r"""
import { LogicalStore } from '/src/core/logical-store.js';

(async () => {
    const databaseName = __DB_NAME_JSON__;
    const store = new LogicalStore({ databaseName });
    await store.open();
    await store.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: 11,
            kind: 'write-set',
            writes: [
                {
                    store: 'nodes',
                    key: 'worker-node',
                    op: 'put',
                    value: {
                        logicalId: 'worker-node', sessionId: 'session-worker', kind: 'tab',
                        containerId: 'session-worker', label: 1048576, revision: 1,
                        url: 'https://example.test/worker', title: 'worker-journal-title'
                    }
                },
                {
                    store: 'exportOutbox',
                    key: 'worker-node',
                    op: 'put',
                    value: {
                        logicalId: 'worker-node', seq: 1, operation: 'upsert', nodeKind: 'tab',
                        bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                        anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                    }
                }
            ],
            createdAt: Date.now()
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: 11 });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    }, { durability: 'strict' });
    postMessage({ type: 'journal-committed', seq: 11, strictDurabilitySupported: store.strictDurabilitySupported });
    // Deliberately stay alive without materializing; the page terminates this worker to simulate a mid-scenario kill.
    await new Promise(() => {});
})().catch(error => {
    postMessage({ type: 'error', message: String((error && error.stack) || error) });
});
"""


def find_chromium_executable(explicit=None):
    """Resolve the documented installed Chromium when Playwright's default revision folder is absent."""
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


def run_flow_schema(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            const db = store.db;
            const storeNames = Array.from(db.objectStoreNames).sort();
            const readTx = db.transaction(storeNames, 'readonly');
            const schema = {};
            for (const name of storeNames) {
                const objectStore = readTx.objectStore(name);
                const indexes = {};
                for (const indexName of Array.from(objectStore.indexNames).sort()) {
                    const index = objectStore.index(indexName);
                    indexes[indexName] = {
                        keyPath: index.keyPath,
                        unique: index.unique,
                        multiEntry: index.multiEntry
                    };
                }
                schema[name] = {
                    keyPath: objectStore.keyPath,
                    autoIncrement: objectStore.autoIncrement,
                    indexes
                };
            }
            const metaDefaults = {
                schemaVersion: await store.read('meta', 'schemaVersion'),
                lastAllocatedSeq: await store.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq')
            };
            await store.runTransaction(['liveLinks'], 'readwrite', tx => {
                tx.put('liveLinks', {
                    nativeTabId: 7, logicalId: 'live-node', sessionId: 'container-a', windowId: 3,
                    nativeGroupId: -1, lastKnownUrl: 'https://example.test/live',
                    lastKnownTitle: 'Live Title', lastKnownIndex: 0,
                    lastPersistedUrl: 'https://example.test/live', lastPersistedTitle: 'Live Title',
                    updatedAt: 123
                });
            });
            const liveLink = await store.read('liveLinks', 7);

            const labels = [0, 1, 2, 3, 4].map(index => 1048576 * (index + 1));
            await store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                tx.put('sessions', {
                    sessionId: 'container-a', name: 'Container A', createdAt: 1, updatedAt: 1,
                    lastActiveLogicalId: null, lastBoundWindowId: null,
                    logicalTabCount: 5, rootItemCount: 5, revision: 1
                });
                labels.forEach((label, index) => {
                    tx.put('nodes', {
                        logicalId: `node-${index}`, sessionId: 'container-a', kind: 'tab',
                        containerId: 'container-a', label, revision: 1,
                        url: `https://example.test/${index}`, title: `Title ${index}`
                    });
                });
            });
            const summarizePage = page => ({
                items: page.items.map(item => item.logicalId),
                labels: page.items.map(item => item.label),
                hasMoreBefore: page.hasMoreBefore,
                hasMoreAfter: page.hasMoreAfter,
                childCount: page.childCount
            });
            const pages = {
                first: summarizePage(await store.queryContainerPage('container-a', { limit: 2 })),
                after: summarizePage(await store.queryContainerPage('container-a', { afterLabel: labels[1], limit: 2 })),
                before: summarizePage(await store.queryContainerPage('container-a', { beforeLabel: labels[3], limit: 2 })),
                all: summarizePage(await store.queryContainerPage('container-a', { limit: 10 })),
                afterLast: summarizePage(await store.queryContainerPage('container-a', { afterLabel: labels[4], limit: 2 })),
                afterBeforeFirst: summarizePage(await store.queryContainerPage('container-a', { afterLabel: 1, limit: 2 })),
                afterExactFirst: summarizePage(await store.queryContainerPage('container-a', { afterLabel: labels[0], limit: 10 })),
                beforeBeyondLast: summarizePage(await store.queryContainerPage('container-a', { beforeLabel: labels[4] + 1, limit: 10 })),
                beforeExactFirst: summarizePage(await store.queryContainerPage('container-a', { beforeLabel: labels[0], limit: 2 })),
                beforeBetween: summarizePage(await store.queryContainerPage('container-a', { beforeLabel: labels[2] + 1, limit: 2 })),
                betweenEmpty: summarizePage(await store.queryContainerPage('container-a', { afterLabel: labels[1], beforeLabel: labels[1] + 1, limit: 5 }))
            };

            let uniqueRejected = false;
            let uniqueError = null;
            try {
                await store.runTransaction(['nodes'], 'readwrite', tx => {
                    tx.put('nodes', {
                        logicalId: 'duplicate-label', sessionId: 'container-a', kind: 'tab',
                        containerId: 'container-a', label: labels[0], revision: 1,
                        url: 'https://example.test/duplicate', title: 'Duplicate'
                    });
                });
            } catch (error) {
                uniqueRejected = true;
                uniqueError = String(error && error.name ? error.name : error);
            }
            const duplicateNode = await store.read('nodes', 'duplicate-label');

            await store.runTransaction(['opJournal'], 'readwrite', tx => {
                tx.put('opJournal', { seq: 1, kind: 'write-set', writes: [], createdAt: 1 });
            });
            let strictDurability = null;
            let rollbackRejected = false;
            let rollbackError = null;
            try {
                await store.runTransaction(['nodes', 'exportOutbox', 'opJournal'], 'readwrite', tx => {
                    strictDurability = tx.raw && tx.raw.durability ? tx.raw.durability : null;
                    tx.put('nodes', {
                        logicalId: 'rollback-node', sessionId: 'session-rb', kind: 'tab',
                        containerId: 'session-rb', label: 1048576, revision: 1,
                        url: 'https://example.test/rb', title: 'Rollback Node'
                    });
                    tx.put('exportOutbox', {
                        logicalId: 'rollback-node', seq: 1, operation: 'upsert', nodeKind: 'tab',
                        bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                        anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                    });
                    tx.delete('opJournal', 1);
                    throw new Error('strict rollback probe');
                }, { durability: 'strict' });
            } catch (error) {
                rollbackRejected = /strict rollback probe/.test(String(error));
                rollbackError = String(error);
            }
            const rollbackState = {
                node: await store.read('nodes', 'rollback-node'),
                outbox: await store.read('exportOutbox', 'rollback-node'),
                journalRow: await store.read('opJournal', 1)
            };
            const strictDurabilitySupported = store.strictDurabilitySupported;
            let invalidDurabilityRejected = false;
            let invalidDurabilityError = null;
            try {
                await store.runTransaction(['meta'], 'readwrite', tx => {
                    tx.put('meta', { key: 'invalid-durability', value: 1 });
                }, { durability: 'bogus' });
            } catch (error) {
                invalidDurabilityRejected = error instanceof TypeError;
                invalidDurabilityError = String(error && error.message ? error.message : error);
            }
            const invalidDurabilityMeta = await store.read('meta', 'invalid-durability');
            const strictDurabilitySupportedAfterInvalid = store.strictDurabilitySupported;
            store.close();
            return {
                schema,
                metaDefaults,
                liveLink,
                pages,
                uniqueRejected,
                uniqueError,
                duplicateNode: duplicateNode || null,
                strictDurability,
                strictDurabilitySupported,
                rollbackRejected,
                rollbackError,
                rollbackState,
                invalidDurabilityRejected,
                invalidDurabilityError,
                invalidDurabilityMeta: invalidDurabilityMeta || null,
                strictDurabilitySupportedAfterInvalid
            };
        }""",
        {"databaseName": database_name},
    )


def run_flow_reopen(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const replayWrites = [
                {
                    store: 'nodes', key: 'reopen-node', op: 'put',
                    value: {
                        logicalId: 'reopen-node', sessionId: 'session-reopen', kind: 'tab',
                        containerId: 'session-reopen', label: 1048576, revision: 3,
                        url: 'https://example.test/reopen', title: 'Replayed After Close'
                    }
                },
                {
                    store: 'exportOutbox', key: 'reopen-node', op: 'put',
                    value: {
                        logicalId: 'reopen-node', seq: 4, operation: 'upsert', nodeKind: 'tab',
                        bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                        anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 3
                    }
                }
            ];
            const firstStore = new LogicalStore({ databaseName });
            await firstStore.open();
            await firstStore.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
                tx.put('opJournal', { seq: 5, kind: 'write-set', writes: replayWrites, createdAt: 50 });
                tx.put('meta', { key: 'lastAllocatedSeq', value: 5 });
                tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
            }, { durability: 'strict' });
            const seededJournal = await firstStore.readAll('opJournal');
            const nodesBeforeReplay = await firstStore.readAll('nodes');
            firstStore.close();

            const secondStore = new LogicalStore({ databaseName });
            await secondStore.open();
            const pipeline = new MutationPipeline({ store: secondStore });
            await pipeline.init();
            const replayState = {
                node: await secondStore.read('nodes', 'reopen-node'),
                outbox: await secondStore.read('exportOutbox', 'reopen-node'),
                journalRows: await secondStore.readAll('opJournal'),
                lastAllocatedSeq: await secondStore.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await secondStore.read('meta', 'lastMaterializedSeq'),
                health: pipeline.getHealth()
            };
            const liveReceipt = pipeline.enqueueWrites([
                {
                    store: 'nodes', key: 'live-node', op: 'put',
                    value: {
                        logicalId: 'live-node', sessionId: 'session-live', kind: 'tab',
                        containerId: 'session-live', label: 1048576, revision: 1,
                        url: 'https://example.test/live', title: 'Strict Live Write'
                    }
                },
                {
                    store: 'exportOutbox', key: 'live-node', op: 'put',
                    value: {
                        logicalId: 'live-node', seq: 6, operation: 'upsert', nodeKind: 'tab',
                        bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                        anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                    }
                }
            ], { strict: true });
            await liveReceipt.durable;
            await liveReceipt.materialized;
            const liveState = {
                receiptSeq: liveReceipt.seq,
                node: await secondStore.read('nodes', 'live-node'),
                outbox: await secondStore.read('exportOutbox', 'live-node'),
                journalRows: await secondStore.readAll('opJournal'),
                lastAllocatedSeq: await secondStore.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await secondStore.read('meta', 'lastMaterializedSeq'),
                health: pipeline.getHealth()
            };
            await pipeline.close();
            secondStore.close();

            const thirdStore = new LogicalStore({ databaseName });
            await thirdStore.open();
            const persisted = {
                reopenNode: await thirdStore.read('nodes', 'reopen-node'),
                liveNode: await thirdStore.read('nodes', 'live-node'),
                journalRows: await thirdStore.readAll('opJournal')
            };
            thirdStore.close();
            return { seededJournal, nodesBeforeReplay, replayState, liveState, persisted };
        }""",
        {"databaseName": database_name},
    )


def run_flow_pipeline_abort(page, database_name):
    """Real MutationPipeline materialization abort rollback, retained journal row, and fresh-init replay."""
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            const originalRunTransaction = store.runTransaction.bind(store);
            let abortInjected = false;
            // Harness hook: let the production materialization scope submit real IDB requests, then throw so IndexedDB aborts the whole transaction.
            store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                if (!abortInjected && mode === 'readwrite' && names.includes('nodes') && names.includes('opJournal')) {
                    abortInjected = true;
                    return originalRunTransaction(storeNames, mode, tx => {
                        scopeFn(tx);
                        throw new Error('injected materialization abort');
                    }, options);
                }
                return originalRunTransaction(storeNames, mode, scopeFn, options);
            };
            const pipeline = new MutationPipeline({ store });
            await pipeline.init();
            const receipt = pipeline.enqueueWrites([
                {
                    store: 'nodes', key: 'abort-rollback-node', op: 'put',
                    value: {
                        logicalId: 'abort-rollback-node', sessionId: 'session-abort', kind: 'tab',
                        containerId: 'session-abort', label: 1048576, revision: 1,
                        url: 'https://example.test/abort', title: 'Abort Rollback Node'
                    }
                },
                {
                    store: 'exportOutbox', key: 'abort-rollback-node', op: 'put',
                    value: {
                        logicalId: 'abort-rollback-node', seq: 9, operation: 'upsert', nodeKind: 'tab',
                        bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                        anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                    }
                },
                {
                    store: 'liveLinks', key: 501, op: 'put',
                    value: {
                        nativeTabId: 501, logicalId: 'abort-rollback-node', sessionId: 'session-abort',
                        windowId: 1, nativeGroupId: -1, lastKnownUrl: 'https://example.test/abort',
                        lastKnownTitle: 'Abort Rollback Node', lastKnownIndex: 0,
                        lastPersistedUrl: 'https://example.test/abort', lastPersistedTitle: 'Abort Rollback Node',
                        updatedAt: 501
                    }
                }
            ]);
            await receipt.durable;
            let materializedRejected = false;
            let materializedError = null;
            try {
                await receipt.materialized;
            } catch (error) {
                materializedRejected = true;
                materializedError = String(error && error.message ? error.message : error);
            }
            let pendingError = null;
            try {
                await pipeline.materializePending();
            } catch (error) {
                pendingError = String(error && error.message ? error.message : error);
            }
            const summarizeHealth = health => ({
                initialized: health.initialized,
                closed: health.closed,
                pendingCount: health.pendingCount,
                lastAllocatedSeq: health.lastAllocatedSeq,
                lastMaterializedSeq: health.lastMaterializedSeq,
                strictDurabilitySupported: health.strictDurabilitySupported,
                strictDurabilityRequests: health.strictDurabilityRequests,
                terminalErrorMessage: health.terminalError ? String(health.terminalError.message || health.terminalError) : null
            });
            const afterAbort = {
                abortInjected,
                receiptSeq: receipt.seq,
                journalRows: await store.readAll('opJournal'),
                node: (await store.read('nodes', 'abort-rollback-node')) || null,
                outbox: (await store.read('exportOutbox', 'abort-rollback-node')) || null,
                liveLink: (await store.read('liveLinks', 501)) || null,
                lastAllocatedSeq: await store.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq'),
                materializedRejected,
                materializedError,
                pendingError,
                health: summarizeHealth(pipeline.getHealth())
            };
            await pipeline.close();

            const recoveryPipeline = new MutationPipeline({ store });
            await recoveryPipeline.init();
            const afterReplay = {
                node: (await store.read('nodes', 'abort-rollback-node')) || null,
                outbox: (await store.read('exportOutbox', 'abort-rollback-node')) || null,
                liveLink: (await store.read('liveLinks', 501)) || null,
                journalRows: await store.readAll('opJournal'),
                lastAllocatedSeq: await store.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq'),
                health: summarizeHealth(recoveryPipeline.getHealth())
            };
            await recoveryPipeline.close();
            store.close();

            const verifyStore = new LogicalStore({ databaseName });
            await verifyStore.open();
            const persisted = {
                node: (await verifyStore.read('nodes', 'abort-rollback-node')) || null,
                outbox: (await verifyStore.read('exportOutbox', 'abort-rollback-node')) || null,
                liveLink: (await verifyStore.read('liveLinks', 501)) || null,
                journalRows: await verifyStore.readAll('opJournal')
            };
            verifyStore.close();
            return { afterAbort, afterReplay, persisted };
        }""",
        {"databaseName": database_name},
    )


def run_flow_watermark_batch(page, database_name):
    """Real IndexedDB proof that a paused serial journal batch commits only that batch's maximum seq."""
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            const originalRunTransaction = store.runTransaction.bind(store);
            let releaseGate;
            const gate = new Promise(resolve => { releaseGate = resolve; });
            let signalEntered;
            const entered = new Promise(resolve => { signalEntered = resolve; });
            let gateTriggered = false;
            // Pause the first materialization transaction after its journal transaction committed and after all three items were enqueued in memory.
            store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                if (!gateTriggered && mode === 'readwrite' && names.includes('nodes') && names.includes('opJournal')) {
                    gateTriggered = true;
                    signalEntered();
                    await gate;
                }
                return originalRunTransaction(storeNames, mode, scopeFn, options);
            };
            const pipeline = new MutationPipeline({ store, maxBatchSize: 1 });
            await pipeline.init();
            const receipts = [];
            for (let index = 0; index < 3; index += 1) {
                const logicalId = `watermark-node-${index + 1}`;
                receipts.push(pipeline.enqueueWrites([
                    {
                        store: 'nodes', key: logicalId, op: 'put',
                        value: {
                            logicalId, sessionId: 'session-watermark', kind: 'tab',
                            containerId: 'session-watermark', label: 1048576 * (index + 1), revision: 1,
                            url: `https://example.test/watermark-${index + 1}`, title: `Watermark ${index + 1}`
                        }
                    },
                    {
                        store: 'exportOutbox', key: logicalId, op: 'put',
                        value: {
                            logicalId, seq: index + 1, operation: 'upsert', nodeKind: 'tab',
                            bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                            anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                        }
                    }
                ]));
            }
            await Promise.all([receipts[0].durable, entered]);
            const partial = {
                gateTriggered,
                seqs: receipts.map(receipt => receipt.seq),
                journalSeqs: (await store.readAll('opJournal')).map(row => row.seq),
                lastAllocatedSeq: await store.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq'),
                nodeIds: (await store.readAll('nodes')).map(node => node.logicalId),
                outboxIds: (await store.readAll('exportOutbox')).map(record => record.logicalId),
                pendingCount: pipeline.getPendingCount(),
                health: pipeline.getHealth()
            };
            releaseGate();
            await Promise.all(receipts.map(receipt => receipt.materialized));
            const final = {
                journalRows: await store.readAll('opJournal'),
                nodeIds: (await store.readAll('nodes')).map(node => node.logicalId).sort(),
                outboxIds: (await store.readAll('exportOutbox')).map(record => record.logicalId).sort(),
                lastAllocatedSeq: await store.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq'),
                health: pipeline.getHealth()
            };
            await pipeline.close();
            store.close();
            return {
                partial: {
                    gateTriggered: partial.gateTriggered,
                    seqs: partial.seqs,
                    journalSeqs: partial.journalSeqs,
                    lastAllocatedSeq: partial.lastAllocatedSeq,
                    lastMaterializedSeq: partial.lastMaterializedSeq,
                    nodeIds: partial.nodeIds,
                    outboxIds: partial.outboxIds,
                    pendingCount: partial.pendingCount,
                    health: {
                        initialized: partial.health.initialized,
                        lastAllocatedSeq: partial.health.lastAllocatedSeq,
                        lastMaterializedSeq: partial.health.lastMaterializedSeq
                    }
                },
                final: {
                    journalRows: final.journalRows,
                    nodeIds: final.nodeIds,
                    outboxIds: final.outboxIds,
                    lastAllocatedSeq: final.lastAllocatedSeq,
                    lastMaterializedSeq: final.lastMaterializedSeq,
                    health: {
                        initialized: final.health.initialized,
                        lastAllocatedSeq: final.health.lastAllocatedSeq,
                        lastMaterializedSeq: final.health.lastMaterializedSeq,
                        pendingCount: final.health.pendingCount
                    }
                }
            };
        }""",
        {"databaseName": database_name},
    )


def run_flow_worker_termination(page, database_name, base_url):
    return page.evaluate(
        """async ({ databaseName, workerUrl }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const worker = new Worker(workerUrl + '?db=' + encodeURIComponent(databaseName), { type: 'module', name: 'core-idb-journal-worker' });
            const workerMessage = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Worker timeout waiting for journal commit')), 10000);
                worker.onmessage = event => { clearTimeout(timer); resolve(event.data); };
                worker.onerror = event => { clearTimeout(timer); reject(new Error('Worker error: ' + event.message)); };
            });
            if (!workerMessage || workerMessage.type !== 'journal-committed') {
                throw new Error('Worker failed to commit journal row: ' + JSON.stringify(workerMessage));
            }
            const peekStore = new LogicalStore({ databaseName });
            await peekStore.open();
            const beforeTermination = {
                journalRows: await peekStore.readAll('opJournal'),
                node: await peekStore.read('nodes', 'worker-node'),
                outbox: await peekStore.read('exportOutbox', 'worker-node')
            };
            peekStore.close();
            worker.terminate();
            await new Promise(resolve => setTimeout(resolve, 100));

            const replayStore = new LogicalStore({ databaseName });
            await replayStore.open();
            const pipeline = new MutationPipeline({ store: replayStore });
            await pipeline.init();
            const afterReplay = {
                node: await replayStore.read('nodes', 'worker-node'),
                outbox: await replayStore.read('exportOutbox', 'worker-node'),
                journalRows: await replayStore.readAll('opJournal'),
                lastAllocatedSeq: await replayStore.read('meta', 'lastAllocatedSeq'),
                lastMaterializedSeq: await replayStore.read('meta', 'lastMaterializedSeq')
            };
            await pipeline.close();
            replayStore.close();

            const verifyStore = new LogicalStore({ databaseName });
            await verifyStore.open();
            const persisted = {
                node: await verifyStore.read('nodes', 'worker-node'),
                journalRows: await verifyStore.readAll('opJournal')
            };
            verifyStore.close();
            return { workerMessage, beforeTermination, afterReplay, persisted };
        }""",
        {"databaseName": database_name, "workerUrl": f"{base_url}/verify-worker.js"},
    )


def run_flow_page_termination(context, base_url, database_name):
    first_page = context.new_page()
    first_page.goto(f"{base_url}/harness.html", wait_until="load")
    seeded = first_page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            await store.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
                tx.put('opJournal', {
                    seq: 21,
                    kind: 'write-set',
                    writes: [
                        {
                            store: 'nodes', key: 'page-node', op: 'put',
                            value: {
                                logicalId: 'page-node', sessionId: 'session-page', kind: 'tab',
                                containerId: 'session-page', label: 1048576, revision: 1,
                                url: 'https://example.test/page', title: 'Replayed After Page Termination'
                            }
                        },
                        {
                            store: 'exportOutbox', key: 'page-node', op: 'put',
                            value: {
                                logicalId: 'page-node', seq: 2, operation: 'upsert', nodeKind: 'tab',
                                bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false,
                                anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
                            }
                        }
                    ],
                    createdAt: 70
                });
                tx.put('meta', { key: 'lastAllocatedSeq', value: 21 });
                tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
            }, { durability: 'strict' });
            const journalRows = await store.readAll('opJournal');
            const node = await store.read('nodes', 'page-node');
            // Intentionally leave the page and its connection to terminate without materializing or closing cleanly.
            return { journalRows, node: node || null };
        }""",
        {"databaseName": database_name},
    )
    first_page.close()

    second_page = context.new_page()
    second_page.goto(f"{base_url}/harness.html", wait_until="load")
    replayed = second_page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            const pipeline = new MutationPipeline({ store });
            await pipeline.init();
            const result = {
                node: await store.read('nodes', 'page-node'),
                outbox: await store.read('exportOutbox', 'page-node'),
                journalRows: await store.readAll('opJournal'),
                lastMaterializedSeq: await store.read('meta', 'lastMaterializedSeq')
            };
            await pipeline.close();
            store.close();
            return result;
        }""",
        {"databaseName": database_name},
    )
    second_page.close()
    return {"seeded": seeded, "replayed": replayed}


def verify_schema(schema):
    assert sorted(schema.keys()) == sorted(EXPECTED_SCHEMA.keys()), f"store list mismatch: {sorted(schema.keys())}"
    for store_name, expected in EXPECTED_SCHEMA.items():
        actual = schema[store_name]
        assert actual["keyPath"] == expected["keyPath"], f"{store_name} keyPath mismatch: {actual['keyPath']}"
        assert actual["autoIncrement"] is False, f"{store_name} must not autoIncrement"
        assert sorted(actual["indexes"].keys()) == sorted(expected["indexes"].keys()), f"{store_name} index list mismatch: {actual['indexes']}"
        for index_name, expected_index in expected["indexes"].items():
            actual_index = actual["indexes"][index_name]
            assert actual_index["keyPath"] == expected_index["keyPath"], f"{store_name}.{index_name} keyPath mismatch"
            assert actual_index["unique"] is expected_index["unique"], f"{store_name}.{index_name} unique mismatch"
            assert actual_index["multiEntry"] is False, f"{store_name}.{index_name} must not be multiEntry"


def verify_schema_flow(result):
    verify_schema(result["schema"])
    assert result["metaDefaults"]["schemaVersion"]["value"] == 1
    assert result["metaDefaults"]["lastAllocatedSeq"]["value"] == 0
    assert result["metaDefaults"]["lastMaterializedSeq"]["value"] == 0
    assert result["liveLink"]["nativeTabId"] == 7
    assert result["liveLink"]["lastPersistedUrl"] == "https://example.test/live"
    assert result["liveLink"]["lastPersistedTitle"] == "Live Title"

    pages = result["pages"]
    labels = [1048576 * (index + 1) for index in range(5)]
    assert pages["first"] == {"items": ["node-0", "node-1"], "labels": labels[0:2], "hasMoreBefore": False, "hasMoreAfter": True, "childCount": 5}
    assert pages["after"] == {"items": ["node-2", "node-3"], "labels": labels[2:4], "hasMoreBefore": True, "hasMoreAfter": True, "childCount": 5}
    assert pages["before"] == {"items": ["node-1", "node-2"], "labels": labels[1:3], "hasMoreBefore": True, "hasMoreAfter": True, "childCount": 5}
    assert pages["all"] == {"items": ["node-0", "node-1", "node-2", "node-3", "node-4"], "labels": labels, "hasMoreBefore": False, "hasMoreAfter": False, "childCount": 5}
    assert pages["afterLast"] == {"items": [], "labels": [], "hasMoreBefore": False, "hasMoreAfter": False, "childCount": 5}
    assert pages["afterBeforeFirst"] == {"items": ["node-0", "node-1"], "labels": labels[0:2], "hasMoreBefore": False, "hasMoreAfter": True, "childCount": 5}
    assert pages["afterExactFirst"] == {"items": ["node-1", "node-2", "node-3", "node-4"], "labels": labels[1:5], "hasMoreBefore": True, "hasMoreAfter": False, "childCount": 5}
    assert pages["beforeBeyondLast"] == {"items": ["node-0", "node-1", "node-2", "node-3", "node-4"], "labels": labels, "hasMoreBefore": False, "hasMoreAfter": False, "childCount": 5}
    assert pages["beforeExactFirst"] == {"items": [], "labels": [], "hasMoreBefore": False, "hasMoreAfter": False, "childCount": 5}
    assert pages["beforeBetween"] == {"items": ["node-1", "node-2"], "labels": labels[1:3], "hasMoreBefore": True, "hasMoreAfter": True, "childCount": 5}
    assert pages["betweenEmpty"] == {"items": [], "labels": [], "hasMoreBefore": False, "hasMoreAfter": False, "childCount": 5}

    assert result["uniqueRejected"] is True, "unique byContainerLabel index must reject a duplicate container/label"
    assert "ConstraintError" in str(result["uniqueError"]), f"expected ConstraintError, got {result['uniqueError']}"
    assert result["duplicateNode"] is None

    assert result["strictDurabilitySupported"] is True, "Chromium must support strict transaction durability"
    assert result["strictDurability"] == "strict", f"expected raw transaction durability strict, got {result['strictDurability']}"
    assert result["rollbackRejected"] is True
    assert result["rollbackState"]["node"] is None, "nodes row must roll back on strict transaction abort"
    assert result["rollbackState"]["outbox"] is None, "exportOutbox row must roll back on strict transaction abort"
    assert result["rollbackState"]["journalRow"] is not None, "opJournal deletion must roll back on strict transaction abort"
    assert result["rollbackState"]["journalRow"]["seq"] == 1
    assert result["invalidDurabilityRejected"] is True, f"invalid durability must throw TypeError, got {result['invalidDurabilityError']}"
    assert result["invalidDurabilityMeta"] is None, "invalid durability request must not open a transaction or write"
    assert result["strictDurabilitySupportedAfterInvalid"] is True, "invalid durability string must not be recorded as unsupported strict durability"


def verify_reopen_flow(result):
    assert len(result["seededJournal"]) == 1 and result["seededJournal"][0]["seq"] == 5
    assert result["nodesBeforeReplay"] == [], "seeded crash snapshot must not have materialized nodes"
    replay = result["replayState"]
    assert replay["node"]["logicalId"] == "reopen-node"
    assert replay["node"]["title"] == "Replayed After Close"
    assert replay["node"]["label"] == 1048576
    assert replay["outbox"]["logicalId"] == "reopen-node" and replay["outbox"]["seq"] == 4
    assert replay["journalRows"] == [], "replay must delete processed opJournal rows"
    assert replay["lastAllocatedSeq"]["value"] == 5
    assert replay["lastMaterializedSeq"]["value"] == 5
    assert replay["health"]["strictDurabilitySupported"] is True
    live = result["liveState"]
    assert live["receiptSeq"] == 6
    assert live["node"]["title"] == "Strict Live Write"
    assert live["outbox"]["seq"] == 6
    assert live["journalRows"] == []
    assert live["lastAllocatedSeq"]["value"] == 6
    assert live["lastMaterializedSeq"]["value"] == 6
    assert live["health"]["strictDurabilitySupported"] is True
    assert live["health"]["strictDurabilityRequests"] == 1
    persisted = result["persisted"]
    assert persisted["reopenNode"]["title"] == "Replayed After Close"
    assert persisted["liveNode"]["title"] == "Strict Live Write"
    assert persisted["journalRows"] == []


def verify_pipeline_abort_flow(result):
    after = result["afterAbort"]
    assert after["abortInjected"] is True
    assert after["receiptSeq"] == 1
    assert len(after["journalRows"]) == 1 and after["journalRows"][0]["seq"] == 1
    assert len(after["journalRows"][0]["writes"]) == 3
    assert after["node"] is None, "aborted materialization must roll back nodes writes"
    assert after["outbox"] is None, "aborted materialization must roll back exportOutbox writes"
    assert after["liveLink"] is None, "aborted materialization must roll back liveLinks writes"
    assert after["lastAllocatedSeq"]["value"] == 1, "journal commit must persist the committed batch maximum"
    assert after["lastMaterializedSeq"]["value"] == 0, "materialization watermark must not advance on abort"
    assert after["materializedRejected"] is True
    assert "injected materialization abort" in after["materializedError"]
    assert "injected materialization abort" in (after["pendingError"] or "")
    assert "injected materialization abort" in (after["health"]["terminalErrorMessage"] or "")
    assert after["health"]["pendingCount"] == 0

    replay = result["afterReplay"]
    assert replay["node"]["title"] == "Abort Rollback Node"
    assert replay["node"]["label"] == 1048576
    assert replay["outbox"]["logicalId"] == "abort-rollback-node" and replay["outbox"]["seq"] == 9
    assert replay["liveLink"]["nativeTabId"] == 501
    assert replay["journalRows"] == [], "fresh pipeline replay must delete the retained journal row"
    assert replay["lastAllocatedSeq"]["value"] == 1
    assert replay["lastMaterializedSeq"]["value"] == 1
    assert replay["health"]["terminalErrorMessage"] is None

    persisted = result["persisted"]
    assert persisted["node"]["title"] == "Abort Rollback Node"
    assert persisted["outbox"]["logicalId"] == "abort-rollback-node" and persisted["outbox"]["seq"] == 9
    assert persisted["liveLink"]["nativeTabId"] == 501
    assert persisted["journalRows"] == []


def verify_watermark_flow(result):
    partial = result["partial"]
    assert partial["gateTriggered"] is True
    assert partial["seqs"] == [1, 2, 3]
    assert partial["journalSeqs"] == [1], f"only the first maxBatchSize=1 batch may be journaled while paused, got {partial['journalSeqs']}"
    assert partial["lastAllocatedSeq"]["value"] == 1, "journal meta watermark must reflect only the committed batch maximum, not later enqueued items"
    assert partial["lastMaterializedSeq"]["value"] == 0
    assert partial["nodeIds"] == []
    assert partial["outboxIds"] == []
    assert partial["pendingCount"] == 3
    assert partial["health"]["lastAllocatedSeq"] == 3, "in-memory allocation health includes all three queued items"
    assert partial["health"]["lastMaterializedSeq"] == 0

    final = result["final"]
    assert final["journalRows"] == []
    assert final["nodeIds"] == ["watermark-node-1", "watermark-node-2", "watermark-node-3"]
    assert final["outboxIds"] == ["watermark-node-1", "watermark-node-2", "watermark-node-3"]
    assert final["lastAllocatedSeq"]["value"] == 3
    assert final["lastMaterializedSeq"]["value"] == 3
    assert final["health"]["lastAllocatedSeq"] == 3
    assert final["health"]["lastMaterializedSeq"] == 3
    assert final["health"]["pendingCount"] == 0


def verify_worker_flow(result):
    message = result["workerMessage"]
    assert message["type"] == "journal-committed" and message["seq"] == 11
    assert message["strictDurabilitySupported"] is True
    before = result["beforeTermination"]
    assert len(before["journalRows"]) == 1 and before["journalRows"][0]["seq"] == 11
    assert before["node"] is None and before["outbox"] is None, "worker kill must happen before materialization"
    after = result["afterReplay"]
    assert after["node"]["title"] == "worker-journal-title"
    assert after["node"]["logicalId"] == "worker-node"
    assert after["outbox"]["logicalId"] == "worker-node" and after["outbox"]["seq"] == 1
    assert after["journalRows"] == []
    assert after["lastAllocatedSeq"]["value"] == 11
    assert after["lastMaterializedSeq"]["value"] == 11
    persisted = result["persisted"]
    assert persisted["node"]["title"] == "worker-journal-title"
    assert persisted["journalRows"] == []


def verify_page_flow(result):
    seeded = result["seeded"]
    assert len(seeded["journalRows"]) == 1 and seeded["journalRows"][0]["seq"] == 21
    assert seeded["node"] is None
    replayed = result["replayed"]
    assert replayed["node"]["title"] == "Replayed After Page Termination"
    assert replayed["outbox"]["logicalId"] == "page-node" and replayed["outbox"]["seq"] == 2
    assert replayed["journalRows"] == []
    assert replayed["lastMaterializedSeq"]["value"] == 21


def write_evidence(artifacts_dir, evidence):
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / "verify_indexeddb_core.json"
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
    artifacts_dir = Path(args.artifacts_dir) if args.artifacts_dir else TEMP_OPENCODE / f"verify-indexeddb-core-{stamp}"
    profile_dir = Path(tempfile.mkdtemp(prefix=f"verify-idb-core-{stamp}-", dir=str(TEMP_OPENCODE)))
    database_suffix = f"{stamp}-{os.urandom(3).hex()}"
    database_names = {
        "schema": f"it-core-schema-{database_suffix}",
        "reopen": f"it-core-reopen-{database_suffix}",
        "worker": f"it-core-worker-{database_suffix}",
        "page": f"it-core-page-{database_suffix}",
        "pipelineAbort": f"it-core-pipeline-abort-{database_suffix}",
        "watermark": f"it-core-watermark-{database_suffix}",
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

    handler = partial(CoreHarnessHandler, directory=str(REPO_ROOT))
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
                schema_result = run_flow_schema(page, database_names["schema"])
                verify_schema_flow(schema_result)
                evidence["flows"]["schemaAndRollback"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": schema_result,
                }

                flow_started = time.monotonic()
                reopen_result = run_flow_reopen(page, database_names["reopen"])
                verify_reopen_flow(reopen_result)
                evidence["flows"]["closeAndReopenReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": reopen_result,
                }

                flow_started = time.monotonic()
                pipeline_abort_result = run_flow_pipeline_abort(page, database_names["pipelineAbort"])
                verify_pipeline_abort_flow(pipeline_abort_result)
                evidence["flows"]["pipelineAbortReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": pipeline_abort_result,
                }

                flow_started = time.monotonic()
                watermark_result = run_flow_watermark_batch(page, database_names["watermark"])
                verify_watermark_flow(watermark_result)
                evidence["flows"]["watermarkBatchCommit"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": watermark_result,
                }

                flow_started = time.monotonic()
                worker_result = run_flow_worker_termination(page, database_names["worker"], base_url)
                verify_worker_flow(worker_result)
                evidence["flows"]["workerTerminationReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": worker_result,
                }
                page.close()

                flow_started = time.monotonic()
                page_result = run_flow_page_termination(context, base_url, database_names["page"])
                verify_page_flow(page_result)
                evidence["flows"]["pageTerminationReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": page_result,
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
    print(f"PASS: real Chromium IndexedDB schema, strict rollback, pipeline abort/watermark, close/reopen replay, worker/page termination replay")
    print(f"Evidence: {artifact_path}")
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned}, kept={args.keep_profile})")


if __name__ == "__main__":
    main()

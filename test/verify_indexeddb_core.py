"""Real Chromium verification for the v2 direct write-through core storage schema.

The script serves the working tree over a loopback HTTP origin so Chromium can import the production
`src/core/*.js` ES modules directly without a test backdoor. Each scenario uses an isolated database
name inside a disposable persistent Chromium profile under %TEMP%\\opencode, proving real disk-backed
IndexedDB persistence across connections, worker termination, page termination and the v1 -> v2
legacy opJournal-drain migration.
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

# Active version 2 schema: exact primary stores/indexes, no opJournal store.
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
}

# Historical version 1 schema used only to seed legacy profiles before production open() migrates them.
LEGACY_V1_STORE_SPECS = [
    ("meta", "key", []),
    ("sessions", "sessionId", []),
    ("nodes", "logicalId", [
        ("byContainerLabel", ["containerId", "label"], True),
        ("bySessionId", "sessionId", False),
    ]),
    ("liveLinks", "nativeTabId", [
        ("byLogicalId", "logicalId", False),
        ("byWindowId", "windowId", False),
        ("bySessionId", "sessionId", False),
    ]),
    ("nativeGroupLinks", ["windowId", "nativeGroupId"], [
        ("byLogicalGroupId", "logicalGroupId", False),
    ]),
    ("shadowLinks", "bookmarkId", [
        ("byLogicalId", "logicalId", True),
        ("byBaseParent", "baseParentBookmarkId", False),
    ]),
    ("shadowContainers", "containerId", []),
    ("exportOutbox", "logicalId", [
        ("bySeq", "seq", False),
    ]),
    ("bookmarkInbox", "key", [
        ("bySeq", "lastSeq", False),
    ]),
    ("shadowConflicts", "conflictId", []),
    ("opJournal", "seq", []),
]


class CoreHarnessHandler(SimpleHTTPRequestHandler):
    """Static file handler plus dynamic module-worker script endpoint."""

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
import { LogicalRepository } from '/src/core/logical-repository.js';

(async () => {
    const databaseName = __DB_NAME_JSON__;
    const store = new LogicalStore({ databaseName });
    await store.open();
    let uuidCounter = 0;
    let clockCounter = 0;
    const repository = new LogicalRepository({
        store,
        cacheSize: 64,
        createUuid: () => `worker-logical-${++uuidCounter}`,
        clock: () => 1700000000000 + (++clockCounter)
    });
    await repository.init();
    const sessionReceipt = await repository.createSession({ name: 'Worker Crash Session' });
    const sessionId = sessionReceipt.value.sessionId;
    const tabReceipt = await repository.createTab({
        sessionId,
        containerId: sessionId,
        url: 'https://worker.test/before',
        title: 'Worker Before',
        liveLink: {
            nativeTabId: 6001,
            windowId: 1,
            nativeGroupId: -1,
            lastKnownIndex: 0,
            lastKnownUrl: 'https://worker.test/before',
            lastKnownTitle: 'Worker Before'
        }
    });
    const logicalId = tabReceipt.value.logicalId;
    const updateReceipt = await repository.updateTabMetadata(logicalId, {
        url: 'https://worker.test/after',
        title: 'Worker After'
    });
    // Resolve only after the action-time atomic transaction committed; then stay alive until terminated.
    postMessage({
        type: 'action-committed',
        sessionId,
        logicalId,
        updateSeq: updateReceipt.seq,
        revision: updateReceipt.value.revision,
        strictDurabilitySupported: store.strictDurabilitySupported
    });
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
                schemaVersion: (await store.read('meta', 'schemaVersion')) || null,
                lastAllocatedSeq: (await store.read('meta', 'lastAllocatedSeq')) || null,
                lastMaterializedSeq: (await store.read('meta', 'lastMaterializedSeq')) || null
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

            let removedStoreRejected = false;
            try {
                await store.runTransaction(['opJournal'], 'readwrite', tx => {
                    tx.put('opJournal', { seq: 1, kind: 'write-set', writes: [], createdAt: 1 });
                });
            } catch (error) {
                removedStoreRejected = true;
            }

            let strictDurability = null;
            let rollbackRejected = false;
            let rollbackError = null;
            try {
                await store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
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
                    throw new Error('strict rollback probe');
                }, { durability: 'strict' });
            } catch (error) {
                rollbackRejected = /strict rollback probe/.test(String(error));
                rollbackError = String(error);
            }
            const rollbackState = {
                node: (await store.read('nodes', 'rollback-node')) || null,
                outbox: (await store.read('exportOutbox', 'rollback-node')) || null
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
            const invalidDurabilityMeta = (await store.read('meta', 'invalid-durability')) || null;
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
                removedStoreRejected,
                strictDurability,
                strictDurabilitySupported,
                rollbackRejected,
                rollbackError,
                rollbackState,
                invalidDurabilityRejected,
                invalidDurabilityError,
                invalidDurabilityMeta,
                strictDurabilitySupportedAfterInvalid
            };
        }""",
        {"databaseName": database_name},
    )


def run_flow_action_time_reopen(page, database_name):
    """Action-time direct write visibility from a second connection + fresh repository reload."""
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            let seq = 0;
            const repository = new LogicalRepository({
                store,
                cacheSize: 64,
                createUuid: () => `action-logical-${++seq}`,
                clock: () => 1700000000000 + seq
            });
            await repository.init();
            const sessionReceipt = await repository.createSession({ name: 'Action Time Session' });
            const sessionId = sessionReceipt.value.sessionId;
            const observer = new LogicalStore({ databaseName });
            await observer.open();
            const createdSession = await observer.read('sessions', sessionId);
            const createdCounters = { logicalTabCount: createdSession.logicalTabCount, rootItemCount: createdSession.rootItemCount };

            const tabReceipt = await repository.createTab({
                sessionId,
                containerId: sessionId,
                url: 'https://action.test/before',
                title: 'Action Before',
                liveLink: {
                    nativeTabId: 4001,
                    windowId: 1,
                    nativeGroupId: -1,
                    lastKnownIndex: 0,
                    lastKnownUrl: 'https://action.test/before',
                    lastKnownTitle: 'Action Before'
                }
            });
            const logicalId = tabReceipt.value.logicalId;
            const createdNode = await observer.read('nodes', logicalId);
            const createdLink = await observer.read('liveLinks', 4001);
            const createdOutbox = await observer.read('exportOutbox', logicalId);
            const createdSessionAfterTab = await observer.read('sessions', sessionId);

            const updateReceipt = await repository.updateTabMetadata(logicalId, {
                url: 'https://action.test/after',
                title: 'Action After'
            });
            // No close, unmount, switch or catch-up helper ran: raw second-connection reads must already show the action.
            const updatedNode = await observer.read('nodes', logicalId);
            const updatedLink = await observer.read('liveLinks', 4001);
            const updatedOutbox = await observer.read('exportOutbox', logicalId);
            observer.close();
            store.close();

            const reopenedStore = new LogicalStore({ databaseName });
            await reopenedStore.open();
            let reopenedSeq = 0;
            const reopenedRepository = new LogicalRepository({
                store: reopenedStore,
                cacheSize: 64,
                createUuid: () => `reopened-logical-${++reopenedSeq}`,
                clock: () => 1700000001000 + reopenedSeq
            });
            await reopenedRepository.init();
            const reloadedNode = await reopenedRepository.getNode(logicalId);
            const reloadedLinks = await reopenedRepository.getLiveLinksForLogical(logicalId);
            const nextReceipt = await reopenedRepository.updateTabMetadata(logicalId, { title: 'After Reload' });
            const nextOutbox = await reopenedStore.read('exportOutbox', logicalId);
            const reopenedSchema = Array.from(reopenedStore.db.objectStoreNames).sort();
            reopenedStore.close();
            return {
                sessionId,
                logicalId,
                createdSession: createdSession ? {
                    sessionId: createdSession.sessionId,
                    name: createdSession.name,
                    logicalTabCount: createdSession.logicalTabCount,
                    rootItemCount: createdSession.rootItemCount
                } : null,
                createdCounters,
                createdNode: createdNode ? { logicalId: createdNode.logicalId, title: createdNode.title, label: createdNode.label } : null,
                createdLink: createdLink ? {
                    nativeTabId: createdLink.nativeTabId,
                    logicalId: createdLink.logicalId,
                    lastPersistedUrl: createdLink.lastPersistedUrl,
                    hasUnmountPending: Object.prototype.hasOwnProperty.call(createdLink, 'unmountPending')
                } : null,
                createdOutbox: createdOutbox ? { seq: createdOutbox.seq, revision: createdOutbox.revision, dirtyContent: createdOutbox.dirtyContent } : null,
                createdSessionAfterTab,
                updateReceipt: { seq: updateReceipt.seq, revision: updateReceipt.value.revision },
                updatedNode: updatedNode ? { url: updatedNode.url, title: updatedNode.title, revision: updatedNode.revision } : null,
                updatedLink: updatedLink ? {
                    lastKnownUrl: updatedLink.lastKnownUrl,
                    lastKnownTitle: updatedLink.lastKnownTitle,
                    lastPersistedUrl: updatedLink.lastPersistedUrl,
                    lastPersistedTitle: updatedLink.lastPersistedTitle,
                    hasUnmountPending: Object.prototype.hasOwnProperty.call(updatedLink, 'unmountPending')
                } : null,
                updatedOutbox: updatedOutbox ? { seq: updatedOutbox.seq, revision: updatedOutbox.revision, dirtyContent: updatedOutbox.dirtyContent } : null,
                reloadedNode: reloadedNode ? { url: reloadedNode.url, title: reloadedNode.title, revision: reloadedNode.revision } : null,
                reloadedLinks: reloadedLinks.map(link => ({
                    nativeTabId: link.nativeTabId,
                    lastPersistedUrl: link.lastPersistedUrl,
                    lastPersistedTitle: link.lastPersistedTitle
                })),
                nextReceipt: { seq: nextReceipt.seq },
                nextOutbox,
                reopenedSchema
            };
        }""",
        {"databaseName": database_name},
    )


def run_flow_worker_termination(page, database_name, base_url):
    return page.evaluate(
        """async ({ databaseName, workerUrl }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const worker = new Worker(workerUrl + '?db=' + encodeURIComponent(databaseName), { type: 'module', name: 'core-direct-write-worker' });
            const workerMessage = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Worker timeout waiting for action commit')), 10000);
                worker.onmessage = event => { clearTimeout(timer); resolve(event.data); };
                worker.onerror = event => { clearTimeout(timer); reject(new Error('Worker error: ' + event.message)); };
            });
            if (!workerMessage || workerMessage.type !== 'action-committed') {
                throw new Error('Worker failed to commit action: ' + JSON.stringify(workerMessage));
            }
            const peekStore = new LogicalStore({ databaseName });
            await peekStore.open();
            const peekNode = await peekStore.read('nodes', workerMessage.logicalId);
            const peekLink = await peekStore.read('liveLinks', 6001);
            const peekOutbox = await peekStore.read('exportOutbox', workerMessage.logicalId);
            const beforeTermination = {
                node: peekNode ? { title: peekNode.title, url: peekNode.url, revision: peekNode.revision } : null,
                link: peekLink ? { logicalId: peekLink.logicalId, lastPersistedUrl: peekLink.lastPersistedUrl, lastPersistedTitle: peekLink.lastPersistedTitle } : null,
                outbox: peekOutbox ? { seq: peekOutbox.seq, revision: peekOutbox.revision, dirtyContent: peekOutbox.dirtyContent } : null,
                schema: Array.from(peekStore.db.objectStoreNames).sort()
            };
            peekStore.close();
            worker.terminate();
            await new Promise(resolve => setTimeout(resolve, 100));

            const replayStore = new LogicalStore({ databaseName });
            await replayStore.open();
            let seq = 0;
            const repository = new LogicalRepository({
                store: replayStore,
                cacheSize: 64,
                createUuid: () => `worker-reopen-${++seq}`,
                clock: () => 1700000100000 + seq
            });
            await repository.init();
            const node = await repository.getNode(workerMessage.logicalId);
            const links = await repository.getLiveLinksForLogical(workerMessage.logicalId);
            const nextReceipt = await repository.updateTabMetadata(workerMessage.logicalId, { title: 'Worker After Reopen' });
            const nextOutbox = await replayStore.read('exportOutbox', workerMessage.logicalId);
            replayStore.close();

            const verifyStore = new LogicalStore({ databaseName });
            await verifyStore.open();
            const persistedNode = await verifyStore.read('nodes', workerMessage.logicalId);
            const persistedSchema = Array.from(verifyStore.db.objectStoreNames).sort();
            verifyStore.close();
            return {
                workerMessage,
                beforeTermination,
                afterReopen: {
                    node: node ? { title: node.title, url: node.url, revision: node.revision } : null,
                    links: links.map(link => ({ nativeTabId: link.nativeTabId, lastPersistedTitle: link.lastPersistedTitle })),
                    nextSeq: nextReceipt.seq,
                    nextOutbox,
                    schema: persistedSchema
                },
                persisted: {
                    node: persistedNode ? { title: persistedNode.title, revision: persistedNode.revision } : null,
                    schema: persistedSchema
                }
            };
        }""",
        {"databaseName": database_name, "workerUrl": f"{base_url}/verify-worker.js"},
    )


def run_flow_page_termination(context, base_url, database_name):
    first_page = context.new_page()
    first_page.goto(f"{base_url}/harness.html", wait_until="load")
    committed = first_page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            let seq = 0;
            const repository = new LogicalRepository({
                store,
                cacheSize: 64,
                createUuid: () => `page-logical-${++seq}`,
                clock: () => 1700000200000 + seq
            });
            await repository.init();
            const session = await repository.createSession({ name: 'Page Crash Session' });
            const tab = await repository.createTab({
                sessionId: session.value.sessionId,
                containerId: session.value.sessionId,
                url: 'https://page.test/initial',
                title: 'Page Initial'
            });
            const update = await repository.updateTabMetadata(tab.value.logicalId, {
                url: 'https://page.test/committed',
                title: 'Page Committed'
            });
            const outbox = await store.read('exportOutbox', tab.value.logicalId);
            return {
                sessionId: session.value.sessionId,
                logicalId: tab.value.logicalId,
                updateSeq: update.seq,
                updateRevision: update.value.revision,
                outbox
            };
        }""",
        {"databaseName": database_name},
    )
    # Terminate the page abruptly without running close/unmount/switch logic.
    first_page.close()

    second_page = context.new_page()
    second_page.goto(f"{base_url}/harness.html", wait_until="load")
    reopened = second_page.evaluate(
        """async ({ databaseName, logicalId }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            let seq = 0;
            const repository = new LogicalRepository({
                store,
                cacheSize: 64,
                createUuid: () => `page-reopen-${++seq}`,
                clock: () => 1700000300000 + seq
            });
            await repository.init();
            const node = await repository.getNode(logicalId);
            const next = await repository.updateTabMetadata(logicalId, { title: 'Page After Reopen' });
            const outbox = await store.read('exportOutbox', logicalId);
            const schema = Array.from(store.db.objectStoreNames).sort();
            store.close();
            return {
                node: node ? { url: node.url, title: node.title, revision: node.revision } : null,
                nextSeq: next.seq,
                outbox,
                schema
            };
        }""",
        {"databaseName": database_name, "logicalId": committed["logicalId"]},
    )
    second_page.close()
    return {"committed": committed, "reopened": reopened}


LEGACY_V1_SPEC_JS = json.dumps(LEGACY_V1_STORE_SPECS)

def run_flow_legacy_migration(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const storeSpecs = """ + LEGACY_V1_SPEC_JS + """;
            const legacyOutboxRow = (logicalId, seq, revision, flags = {}) => ({
                logicalId, seq, operation: 'upsert', nodeKind: 'tab', bookmarkId: null,
                dirtyContent: Boolean(flags.dirtyContent), dirtyPosition: Boolean(flags.dirtyPosition),
                dirtyGroupMeta: Boolean(flags.dirtyGroupMeta), anchorLogicalId: flags.anchorLogicalId ?? null,
                positionRelation: flags.positionRelation ?? null, tombstone: null, revision
            });
            const legacyLiveLink = (nativeTabId, logicalId, url, title, updatedAt) => ({
                nativeTabId, logicalId, sessionId: 'journal-session', windowId: 1, nativeGroupId: -1,
                lastKnownUrl: url, lastKnownTitle: title, lastKnownIndex: 0,
                lastPersistedUrl: url, lastPersistedTitle: title, updatedAt, unmountPending: true
            });
            const legacyNode = (logicalId, sessionId, label, revision, url, title, updatedAt = 1) => ({
                logicalId, sessionId, kind: 'tab', containerId: sessionId, label, revision,
                url, title, createdAt: 1, updatedAt
            });
            const v1Nodes = {
                migratedNode: legacyNode('migrated-node', 'journal-session', 2097152, 1, 'https://legacy.test/v1', 'Legacy V1', 1),
                migratedNodeMid: legacyNode('migrated-node', 'journal-session', 2097152, 2, 'https://legacy.test/v2', 'V2 Title', 2),
                migratedNodeFinal: legacyNode('migrated-node', 'journal-session', 1048576, 3, 'https://legacy.test/final', 'Migrated Final', 3),
                swapNode: legacyNode('swap-node', 'journal-session', 1048576, 1, 'https://legacy.test/swap1', 'Swap V1', 1),
                swapNodeFinal: legacyNode('swap-node', 'journal-session', 2097152, 2, 'https://legacy.test/swap2', 'Swap Final', 2)
            };
            const v1LinkInitial = legacyLiveLink(7001, 'migrated-node', 'https://legacy.test/v1', 'Legacy V1', 1);
            const v1LinkMid = legacyLiveLink(7001, 'migrated-node', 'https://legacy.test/v2', 'V2 Title', 2);
            const v1LinkFinal = legacyLiveLink(7001, 'migrated-node', 'https://legacy.test/final', 'Migrated Final', 3);
            const v1LinkPreExisting = {
                nativeTabId: 8100, logicalId: 'existing-node', sessionId: 'legacy-existing', windowId: 1,
                nativeGroupId: -1, lastKnownUrl: 'https://legacy.test/existing', lastKnownTitle: 'Existing',
                lastKnownIndex: 0, lastPersistedUrl: 'https://legacy.test/existing',
                lastPersistedTitle: 'Existing', updatedAt: 1, unmountPending: true
            };
            const journalRows = [
                {
                    seq: 5, kind: 'write-set', createdAt: 50, writes: [
                        { store: 'sessions', key: 'journal-session', op: 'put', value: {
                            sessionId: 'journal-session', name: 'Journal Session', createdAt: 1, updatedAt: 1,
                            lastActiveLogicalId: null, lastBoundWindowId: null,
                            logicalTabCount: 2, rootItemCount: 2, revision: 1
                        } },
                        { store: 'nodes', key: 'migrated-node', op: 'put', value: v1Nodes.migratedNode },
                        { store: 'nodes', key: 'swap-node', op: 'put', value: v1Nodes.swapNode },
                        { store: 'liveLinks', key: 7001, op: 'put', value: v1LinkInitial },
                        { store: 'exportOutbox', key: 'migrated-node', op: 'put', value: legacyOutboxRow('migrated-node', 101, 1, { dirtyContent: true, dirtyPosition: true }) }
                    ]
                },
                {
                    seq: 6, kind: 'write-set', createdAt: 60, writes: [
                        { store: 'nodes', key: 'migrated-node', op: 'put', value: v1Nodes.migratedNodeMid },
                        { store: 'liveLinks', key: 7001, op: 'put', value: v1LinkMid },
                        { store: 'exportOutbox', key: 'migrated-node', op: 'put', value: legacyOutboxRow('migrated-node', 102, 2, { dirtyContent: true, anchorLogicalId: 'anchor-node', positionRelation: 'after' }) }
                    ]
                },
                {
                    seq: 7, kind: 'write-set', createdAt: 70, writes: [
                        { store: 'nodes', key: 'migrated-node', op: 'put', value: v1Nodes.migratedNodeFinal },
                        { store: 'nodes', key: 'swap-node', op: 'put', value: v1Nodes.swapNodeFinal },
                        { store: 'liveLinks', key: 7001, op: 'put', value: v1LinkFinal },
                        { store: 'exportOutbox', key: 'migrated-node', op: 'put', value: legacyOutboxRow('migrated-node', 103, 3, { dirtyContent: true, dirtyPosition: true }) },
                        { store: 'exportOutbox', key: 'existing-node', op: 'delete' }
                    ]
                }
            ];
            await new Promise((resolve, reject) => {
                const request = indexedDB.open(databaseName, 1);
                request.onupgradeneeded = event => {
                    const db = event.target.result;
                    for (const [storeName, keyPath, indexes] of storeSpecs) {
                        const objectStore = db.createObjectStore(storeName, { keyPath });
                        for (const [indexName, indexKeyPath, unique] of indexes) {
                            objectStore.createIndex(indexName, indexKeyPath, { unique });
                        }
                    }
                };
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const db = request.result;
                    window.__legacyV1VersionBefore = db.version;
                    window.__legacyV1StoresBefore = Array.from(db.objectStoreNames).sort();
                    const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
                    const meta = tx.objectStore('meta');
                    meta.put({ key: 'schemaVersion', value: 1 });
                    meta.put({ key: 'lastAllocatedSeq', value: 7 });
                    meta.put({ key: 'lastMaterializedSeq', value: 5 });
                    meta.put({ key: 'coreMigration', value: { state: 'not-started', version: 1, sessionsDone: [], startedAt: null, completedAt: null } });
                    meta.put({ key: 'rootBookmarkFolderId', value: null });
                    tx.objectStore('sessions').put({
                        sessionId: 'legacy-existing', name: 'Legacy Existing', createdAt: 1, updatedAt: 1,
                        lastActiveLogicalId: null, lastBoundWindowId: null,
                        logicalTabCount: 1, rootItemCount: 1, revision: 1
                    });
                    tx.objectStore('nodes').put(legacyNode('existing-node', 'legacy-existing', 1048576, 1, 'https://legacy.test/existing', 'Existing', 1));
                    tx.objectStore('liveLinks').put(v1LinkPreExisting);
                    tx.objectStore('exportOutbox').put(legacyOutboxRow('existing-node', 55, 1, { dirtyContent: true, dirtyPosition: false }));
                    for (const row of journalRows) tx.objectStore('opJournal').put(row);
                    tx.oncomplete = () => { db.close(); resolve(true); };
                    tx.onerror = () => reject(tx.error);
                    tx.onabort = () => reject(tx.error || new Error('legacy profile seed aborted'));
                };
            });

            const store = new LogicalStore({ databaseName });
            await store.open();
            const migratedSchema = Array.from(store.db.objectStoreNames).sort();
            const migratedVersion = store.db.version;
            const migratedNode = await store.read('nodes', 'migrated-node');
            const swapNode = await store.read('nodes', 'swap-node');
            const migratedLink = await store.read('liveLinks', 7001);
            const preExistingLink = await store.read('liveLinks', 8100);
            const migratedOutbox = await store.read('exportOutbox', 'migrated-node');
            const deletedOutbox = (await store.read('exportOutbox', 'existing-node')) || null;
            const session = await store.read('sessions', 'journal-session');
            const metaSchema = (await store.read('meta', 'schemaVersion')) || null;
            const metaAllocated = (await store.read('meta', 'lastAllocatedSeq')) || null;
            const metaMaterialized = (await store.read('meta', 'lastMaterializedSeq')) || null;
            store.close();

            const freshStore = new LogicalStore({ databaseName });
            await freshStore.open();
            let seq = 0;
            const repository = new LogicalRepository({
                store: freshStore,
                cacheSize: 64,
                createUuid: () => `migration-reopen-${++seq}`,
                clock: () => 1700000400000 + seq
            });
            await repository.init();
            const repoNode = await repository.getNode('migrated-node');
            const repoLinks = await repository.getLiveLinksForLogical('migrated-node');
            const nextReceipt = await repository.updateTabMetadata('migrated-node', { title: 'After Migration' });
            const nextOutbox = await freshStore.read('exportOutbox', 'migrated-node');
            freshStore.close();
            return {
                versionBefore: window.__legacyV1VersionBefore,
                storesBefore: window.__legacyV1StoresBefore,
                migratedVersion,
                migratedSchema,
                migratedNode,
                swapNode,
                migratedLink,
                preExistingLink,
                migratedOutbox,
                deletedOutbox,
                session,
                metaSchema,
                metaAllocated,
                metaMaterialized,
                repoNode: repoNode ? { title: repoNode.title, url: repoNode.url, revision: repoNode.revision } : null,
                repoLinks: repoLinks.map(link => ({ nativeTabId: link.nativeTabId, lastPersistedUrl: link.lastPersistedUrl, lastPersistedTitle: link.lastPersistedTitle })),
                nextReceipt: { seq: nextReceipt.seq },
                nextOutbox
            };
        }""",
        {"databaseName": database_name},
    )


def run_flow_corrupt_legacy_migration(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const storeSpecs = """ + LEGACY_V1_SPEC_JS + """;
            await new Promise((resolve, reject) => {
                const request = indexedDB.open(databaseName, 1);
                request.onupgradeneeded = event => {
                    const db = event.target.result;
                    for (const [storeName, keyPath, indexes] of storeSpecs) {
                        const objectStore = db.createObjectStore(storeName, { keyPath });
                        for (const [indexName, indexKeyPath, unique] of indexes) {
                            objectStore.createIndex(indexName, indexKeyPath, { unique });
                        }
                    }
                };
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const db = request.result;
                    const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
                    tx.objectStore('meta').put({ key: 'schemaVersion', value: 1 });
                    tx.objectStore('meta').put({ key: 'lastAllocatedSeq', value: 2 });
                    tx.objectStore('opJournal').put({ seq: 1, kind: 'write-set', createdAt: 10, writes: [
                        { store: 'nodes', key: 'should-not-land', op: 'put', value: {
                            logicalId: 'should-not-land', sessionId: 'aborted-session', kind: 'tab',
                            containerId: 'aborted-session', label: 1048576, revision: 1,
                            url: 'https://legacy.test/corrupt', title: 'Must Not Land', createdAt: 1, updatedAt: 1
                        } }
                    ] });
                    tx.objectStore('opJournal').put({ seq: 2, kind: 'unsupported-kind', createdAt: 20, writes: [] });
                    tx.oncomplete = () => { db.close(); resolve(true); };
                    tx.onerror = () => reject(tx.error);
                    tx.onabort = () => reject(tx.error || new Error('corrupt legacy seed aborted'));
                };
            });

            const store = new LogicalStore({ databaseName });
            let rejected = false;
            let errorMessage = null;
            try {
                await store.open();
            } catch (error) {
                rejected = true;
                errorMessage = String((error && error.message) || error);
            }
            const raw = await new Promise((resolve, reject) => {
                const request = indexedDB.open(databaseName);
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const db = request.result;
                    const version = db.version;
                    const storeNames = Array.from(db.objectStoreNames).sort();
                    const tx = db.transaction(storeNames, 'readonly');
                    const journalRequest = tx.objectStore('opJournal').getAll();
                    const nodeRequest = tx.objectStore('nodes').getAll();
                    tx.oncomplete = () => {
                        const result = {
                            version,
                            storeNames,
                            journalSeqs: journalRequest.result.map(row => row.seq).sort(),
                            nodeIds: nodeRequest.result.map(node => node.logicalId).sort()
                        };
                        db.close();
                        resolve(result);
                    };
                    tx.onerror = () => reject(tx.error);
                };
            });
            return { rejected, errorMessage, raw };
        }""",
        {"databaseName": database_name},
    )


def verify_schema(schema):
    assert sorted(schema.keys()) == sorted(EXPECTED_SCHEMA.keys()), f"store list mismatch: {sorted(schema.keys())}"
    assert "opJournal" not in schema, "v2 schema must not contain the legacy opJournal store"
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
    assert result["metaDefaults"]["schemaVersion"]["value"] == 2
    assert result["metaDefaults"]["lastAllocatedSeq"] is None, "v2 fresh schema seeds no journal sequence watermark"
    assert result["metaDefaults"]["lastMaterializedSeq"] is None
    assert result["liveLink"]["nativeTabId"] == 7
    assert result["liveLink"]["lastPersistedUrl"] == "https://example.test/live"
    assert result["liveLink"]["lastPersistedTitle"] == "Live Title"
    assert "unmountPending" not in result["liveLink"], "new liveLinks rows carry no legacy marker field"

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
    assert result["removedStoreRejected"] is True, "opJournal must not be an accessible transaction store in v2"
    assert result["strictDurabilitySupported"] is True, "Chromium must support strict transaction durability"
    assert result["strictDurability"] == "strict", f"expected raw transaction durability strict, got {result['strictDurability']}"
    assert result["rollbackRejected"] is True
    assert result["rollbackState"]["node"] is None, "nodes row must roll back on strict transaction abort"
    assert result["rollbackState"]["outbox"] is None, "exportOutbox row must roll back on strict transaction abort"
    assert result["invalidDurabilityRejected"] is True, f"invalid durability must throw TypeError, got {result['invalidDurabilityError']}"
    assert result["invalidDurabilityMeta"] is None, "invalid durability request must not open a transaction or write"
    assert result["strictDurabilitySupportedAfterInvalid"] is True, "invalid durability string must not be recorded as unsupported strict durability"


def verify_action_time_flow(result):
    assert result["createdSession"]["name"] == "Action Time Session"
    assert result["createdCounters"] == {"logicalTabCount": 0, "rootItemCount": 0}
    assert result["createdNode"]["title"] == "Action Before"
    assert result["createdLink"]["lastPersistedUrl"] == "https://action.test/before"
    assert result["createdLink"]["hasUnmountPending"] is False
    assert result["createdOutbox"]["revision"] == 1
    assert result["createdSessionAfterTab"]["logicalTabCount"] == 1
    assert result["createdSessionAfterTab"]["rootItemCount"] == 1
    assert result["updateReceipt"]["revision"] == 2
    assert result["updatedNode"] == {"url": "https://action.test/after", "title": "Action After", "revision": 2}
    assert result["updatedLink"]["lastKnownUrl"] == "https://action.test/after"
    assert result["updatedLink"]["lastPersistedUrl"] == "https://action.test/after"
    assert result["updatedLink"]["lastPersistedTitle"] == "Action After"
    assert result["updatedLink"]["hasUnmountPending"] is False
    assert result["updatedOutbox"]["revision"] == 2
    assert result["updatedOutbox"]["dirtyContent"] is True
    assert result["updatedOutbox"]["seq"] > result["createdOutbox"]["seq"]
    assert result["reloadedNode"]["title"] == "Action After"
    assert result["reloadedNode"]["revision"] == 2
    assert result["reloadedLinks"][0]["lastPersistedTitle"] == "Action After"
    assert result["nextReceipt"]["seq"] >= 1
    assert result["nextOutbox"]["revision"] == 3
    assert result["nextOutbox"]["seq"] > result["updatedOutbox"]["seq"], "fresh repository must resume outbox allocation above committed watermark"
    assert "opJournal" not in result["reopenedSchema"]
    assert sorted(result["reopenedSchema"]) == sorted(EXPECTED_SCHEMA.keys())


def verify_worker_flow(result):
    message = result["workerMessage"]
    assert message["type"] == "action-committed" and message["strictDurabilitySupported"] is True
    before = result["beforeTermination"]
    assert before["node"] == {"title": "Worker After", "url": "https://worker.test/after", "revision": 2}
    assert before["link"]["lastPersistedUrl"] == "https://worker.test/after"
    assert before["link"]["lastPersistedTitle"] == "Worker After"
    assert before["outbox"]["revision"] == 2 and before["outbox"]["dirtyContent"] is True
    assert "opJournal" not in before["schema"]
    after = result["afterReopen"]
    assert after["node"] == {"title": "Worker After", "url": "https://worker.test/after", "revision": 2}
    assert after["links"][0] == {"nativeTabId": 6001, "lastPersistedTitle": "Worker After"}
    assert after["nextSeq"] >= 1
    assert after["nextOutbox"]["revision"] == 3
    assert after["nextOutbox"]["seq"] > before["outbox"]["seq"], "fresh worker repository must resume outbox allocation above committed watermark"
    assert "opJournal" not in after["schema"]
    persisted = result["persisted"]
    assert persisted["node"] == {"title": "Worker After Reopen", "revision": 3}
    assert "opJournal" not in persisted["schema"]


def verify_page_flow(result):
    committed = result["committed"]
    assert committed["updateRevision"] == 2
    reopened = result["reopened"]
    assert reopened["node"] == {"url": "https://page.test/committed", "title": "Page Committed", "revision": 2}
    assert reopened["nextSeq"] >= 1
    assert reopened["outbox"]["revision"] == 3
    assert reopened["outbox"]["dirtyContent"] is True
    assert reopened["outbox"]["seq"] > committed["outbox"]["seq"], "reopened page repository must resume outbox allocation above committed watermark"
    assert "opJournal" not in reopened["schema"]
    assert sorted(reopened["schema"]) == sorted(EXPECTED_SCHEMA.keys())


def verify_legacy_migration_flow(result):
    assert result["versionBefore"] == 1
    assert "opJournal" in result["storesBefore"]
    assert result["migratedVersion"] == 2
    assert sorted(result["migratedSchema"]) == sorted(EXPECTED_SCHEMA.keys())
    assert "opJournal" not in result["migratedSchema"]
    assert result["metaSchema"]["value"] == 2
    assert result["metaAllocated"] is None, "obsolete lastAllocatedSeq watermark must be deleted by migration"
    assert result["metaMaterialized"] is None, "obsolete lastMaterializedSeq watermark must be deleted by migration"

    migrated = result["migratedNode"]
    assert migrated["title"] == "Migrated Final" and migrated["url"] == "https://legacy.test/final"
    assert migrated["revision"] == 3 and migrated["label"] == 1048576, "latest journal write and swapped label must win"
    swap = result["swapNode"]
    assert swap["title"] == "Swap Final" and swap["label"] == 2097152
    assert swap["revision"] == 2, "two-phase label swap must keep both nodes' final labels"
    assert result["session"]["logicalTabCount"] == 2 and result["session"]["rootItemCount"] == 2

    link = result["migratedLink"]
    assert link["logicalId"] == "migrated-node"
    assert link["lastKnownUrl"] == "https://legacy.test/final"
    assert link["lastPersistedUrl"] == "https://legacy.test/final"
    assert link["lastPersistedTitle"] == "Migrated Final"
    assert "unmountPending" not in link, "migration must strip legacy unmountPending from migrated live links"
    existing_link = result["preExistingLink"]
    assert existing_link["nativeTabId"] == 8100 and existing_link["logicalId"] == "existing-node"
    assert "unmountPending" not in existing_link, "migration must strip legacy markers from untouched existing live links"

    outbox = result["migratedOutbox"]
    assert outbox["seq"] == 103 and outbox["revision"] == 3
    assert outbox["dirtyContent"] is True and outbox["dirtyPosition"] is True
    assert result["deletedOutbox"] is None, "coalesced delete in journal row must remove the outbox row"

    repo_node = result["repoNode"]
    assert repo_node == {"title": "Migrated Final", "url": "https://legacy.test/final", "revision": 3}
    assert result["repoLinks"][0]["lastPersistedTitle"] == "Migrated Final"
    assert result["nextReceipt"]["seq"] >= 1
    next_outbox = result["nextOutbox"]
    assert next_outbox["revision"] == 4
    assert next_outbox["seq"] > 103, f"post-migration outbox allocation must resume above migrated watermark, got {next_outbox['seq']}"


def verify_corrupt_legacy_flow(result):
    assert result["rejected"] is True, "corrupt opJournal migration must reject instead of exposing partial state"
    assert result["errorMessage"], "corrupt migration rejection must carry an error message"
    raw = result["raw"]
    assert raw["version"] == 1, "aborted migration must keep the database at schema version 1"
    assert "opJournal" in raw["storeNames"]
    assert raw["journalSeqs"] == [1, 2], "aborted migration must retain every legacy journal row"
    assert raw["nodeIds"] == [], "aborted migration must not partially apply earlier journal rows"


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
        "actionTime": f"it-core-action-{database_suffix}",
        "worker": f"it-core-worker-{database_suffix}",
        "page": f"it-core-page-{database_suffix}",
        "legacy": f"it-core-legacy-{database_suffix}",
        "corruptLegacy": f"it-core-corrupt-{database_suffix}",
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
                action_result = run_flow_action_time_reopen(page, database_names["actionTime"])
                verify_action_time_flow(action_result)
                evidence["flows"]["actionTimeAndReopen"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": action_result,
                }

                flow_started = time.monotonic()
                worker_result = run_flow_worker_termination(page, database_names["worker"], base_url)
                verify_worker_flow(worker_result)
                evidence["flows"]["workerTerminationActionRecovery"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": worker_result,
                }

                flow_started = time.monotonic()
                legacy_result = run_flow_legacy_migration(page, database_names["legacy"])
                verify_legacy_migration_flow(legacy_result)
                evidence["flows"]["legacyV1ToV2JournalMigration"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": legacy_result,
                }

                flow_started = time.monotonic()
                corrupt_result = run_flow_corrupt_legacy_migration(page, database_names["corruptLegacy"])
                verify_corrupt_legacy_flow(corrupt_result)
                evidence["flows"]["corruptLegacyMigrationAbort"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": corrupt_result,
                }
                page.close()

                flow_started = time.monotonic()
                page_result = run_flow_page_termination(context, base_url, database_names["page"])
                verify_page_flow(page_result)
                evidence["flows"]["pageTerminationActionRecovery"] = {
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
    print("PASS: real Chromium v2 schema, strict rollback, action-time direct visibility, worker/page action crash recovery, v1->v2 opJournal drain migration and corrupt migration abort")
    print(f"Evidence: {artifact_path}")
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned}, kept={args.keep_profile})")


if __name__ == "__main__":
    main()

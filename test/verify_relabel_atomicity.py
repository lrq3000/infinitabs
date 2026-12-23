"""Real Chromium verification for atomic multi-chunk relabel materialization and crash replay.

The script serves the working tree over loopback HTTP, opens isolated IndexedDB database names in a disposable
persistent Chromium profile under %TEMP%\\opencode, and imports the production LogicalStore, MutationPipeline,
and LogicalRepository modules directly. It proves with the real byContainerLabel unique index that:

1. A multi-chunk relabel plan (122 shifted nodes across 2 repository chunks) with pipeline maxBatchSize=1 and
   strictByDefault journals and materializes in exactly one transaction each without a ConstraintError.
2. A worker killed after the grouped strict journal commit but before materialization leaves grouped journal
   rows that a fresh pipeline (maxBatchSize=1) replays in one atomic transaction with exact order, revisions,
   outbox state, and drained journal.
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


FIXTURE_SCRIPT = r"""
export const FAST_SESSION_ID = 'fast-relabel-session';
export const FAST_NODE_COUNT = 700;
export const FAST_ANCHOR_INDEX = 300;
export const FAST_SLACK_INDEX = 423;
export const FAST_REVISION = 7;
export const FAST_NEW_ID = 'fast-relabel-new-1';
export const FAST_OUTBOX_SAMPLE = [0, 1, 2, 300, 301, 698, 699];

export function fastNode(index) {
    return {
        logicalId: `fast-node-${String(index).padStart(4, '0')}`,
        sessionId: FAST_SESSION_ID,
        kind: 'tab',
        containerId: FAST_SESSION_ID,
        label: index + 1 + (index >= FAST_SLACK_INDEX ? 1 : 0),
        revision: FAST_REVISION,
        url: `https://fast-relabel.test/${index}`,
        title: `Fast node ${index}`,
        createdAt: 1,
        updatedAt: 1
    };
}

export function seededOutboxRows() {
    return FAST_OUTBOX_SAMPLE.map((index, offset) => ({
        logicalId: fastNode(index).logicalId,
        seq: 90000 + offset,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: null,
        dirtyContent: false,
        dirtyPosition: false,
        dirtyGroupMeta: false,
        anchorLogicalId: null,
        positionRelation: null,
        tombstone: null,
        revision: FAST_REVISION
    }));
}

export function expectedFastOrderIds() {
    const ids = [];
    for (let index = 0; index < FAST_NODE_COUNT; index += 1) {
        const logicalId = fastNode(index).logicalId;
        if (index === FAST_ANCHOR_INDEX + 1) ids.push(FAST_NEW_ID);
        ids.push(logicalId);
    }
    return ids;
}

export async function seedFastFixture(store) {
    const outboxRows = seededOutboxRows();
    await store.runTransaction(['sessions', 'nodes', 'exportOutbox'], 'readwrite', tx => {
        tx.put('sessions', {
            sessionId: FAST_SESSION_ID,
            name: `Session ${FAST_SESSION_ID}`,
            createdAt: 1,
            updatedAt: 1,
            lastActiveLogicalId: null,
            lastBoundWindowId: null,
            logicalTabCount: FAST_NODE_COUNT,
            rootItemCount: FAST_NODE_COUNT,
            revision: 1
        });
        for (let index = 0; index < FAST_NODE_COUNT; index += 1) tx.put('nodes', fastNode(index));
        for (const row of outboxRows) tx.put('exportOutbox', row);
    });
}

export function summarizeFastFixture(nodes, outboxRows, journalRows) {
    const ordered = [...nodes].sort((left, right) => left.label - right.label);
    const existingIds = new Set();
    for (let index = 0; index < FAST_NODE_COUNT; index += 1) existingIds.add(fastNode(index).logicalId);
    const labels = ordered.map(node => node.label);
    const byId = new Map(ordered.map(node => [node.logicalId, node]));
    let existingRevisionsPreserved = true;
    for (const node of ordered) {
        if (!existingIds.has(node.logicalId)) continue;
        const original = fastNode(Number(node.logicalId.slice('fast-node-'.length)));
        if (node.revision !== original.revision || node.title !== original.title || node.url !== original.url
            || node.containerId !== original.containerId || node.sessionId !== original.sessionId) {
            existingRevisionsPreserved = false;
        }
    }
    const seeded = seededOutboxRows();
    const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
    const seededOutboxRowsUnchanged = seeded.every(original => {
        const current = outboxById.get(original.logicalId);
        return Boolean(current) && JSON.stringify(current) === JSON.stringify(original);
    });
    let strictlyIncreasing = true;
    for (let index = 1; index < labels.length; index += 1) {
        if (!(labels[index] > labels[index - 1])) strictlyIncreasing = false;
    }
    return {
        orderedIds: ordered.map(node => node.logicalId),
        expectedIds: expectedFastOrderIds(),
        labelsPositiveSafe: labels.every(label => Number.isSafeInteger(label) && label > 0),
        labelsUnique: new Set(labels).size === labels.length,
        labelsStrictlyIncreasing: strictlyIncreasing,
        orderedCount: ordered.length,
        existingRevisionsPreserved,
        newNode: byId.get(FAST_NEW_ID) || null,
        outboxRowCount: outboxRows.length,
        seededOutboxCount: seeded.length,
        seededOutboxRowsUnchanged,
        newOutbox: outboxById.get(FAST_NEW_ID) || null,
        journalRowsAfter: journalRows.length
    };
}
"""


WORKER_SCRIPT = r"""
import { LogicalStore } from '/src/core/logical-store.js';
import { MutationPipeline } from '/src/core/mutation-pipeline.js';
import { LogicalRepository } from '/src/core/logical-repository.js';
import * as fixture from '/verify-relabel-atomicity-fixture.js';

(async () => {
    const databaseName = __DB_NAME_JSON__;
    const store = new LogicalStore({ databaseName });
    await store.open();
    await fixture.seedFastFixture(store);
    const pipeline = new MutationPipeline({ store, maxBatchSize: 1, strictByDefault: true });
    const repo = new LogicalRepository({
        store,
        pipeline,
        createUuid: () => fixture.FAST_NEW_ID,
        clock: () => 9000
    });
    await repo.init();

    const originalRunTransaction = store.runTransaction.bind(store);
    let blocked = false;
    store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        // Materialization folds node writes with journal deletion and meta watermark; the strict journal transaction only touches opJournal/meta.
        if (!blocked && mode === 'readwrite' && names.includes('nodes') && names.includes('opJournal')) {
            blocked = true;
            postMessage({ type: 'materialization-blocked' });
            await new Promise(() => {});
        }
        return originalRunTransaction(storeNames, mode, scopeFn, options);
    };
    const createPromise = repo.createTab({
        sessionId: fixture.FAST_SESSION_ID,
        containerId: fixture.FAST_SESSION_ID,
        url: 'https://fast-new.test/',
        title: 'Fast relabel insert',
        anchorLogicalId: fixture.fastNode(fixture.FAST_ANCHOR_INDEX).logicalId,
        relation: 'after'
    });
    createPromise.then(
        receipt => postMessage({ type: 'create-resolved', seq: receipt.seq }),
        error => postMessage({ type: 'error', message: String((error && error.stack) || error) })
    );
})().catch(error => {
    postMessage({ type: 'error', message: String((error && error.stack) || error) });
});
"""


class RelabelHarnessHandler(SimpleHTTPRequestHandler):
    """Static file handler plus fixture module, harness page, and parameterized worker script routes."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep test output quiet
        return

    def _send_js(self, body):
        encoded = body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/javascript; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/harness.html":
            body = (
                "<!doctype html><html><head><meta charset='utf-8'><title>InfiniTabs relabel atomicity harness</title></head>"
                "<body><script>window.__harnessReady = true;</script></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/verify-relabel-atomicity-fixture.js":
            self._send_js(FIXTURE_SCRIPT)
            return
        if parsed.path == "/verify-relabel-atomicity-worker.js":
            database_name = parse_qs(parsed.query).get("db", [""])[0]
            self._send_js(WORKER_SCRIPT.replace("__DB_NAME_JSON__", json.dumps(database_name)))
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


def run_relabel_atomicity_flow(page, database_name):
    return page.evaluate(
        """async ({ databaseName }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const fixture = await import('/verify-relabel-atomicity-fixture.js');
            const store = new LogicalStore({ databaseName });
            await store.open();
            await fixture.seedFastFixture(store);
            const pipeline = new MutationPipeline({ store, maxBatchSize: 1, strictByDefault: true });
            const repo = new LogicalRepository({
                store,
                pipeline,
                createUuid: () => fixture.FAST_NEW_ID,
                clock: () => 5000
            });
            await repo.init();

            const txLog = [];
            const originalRunTransaction = store.runTransaction.bind(store);
            store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                let committed = false;
                try {
                    const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                    committed = true;
                    return result;
                } finally {
                    txLog.push({
                        names: [...names],
                        mode,
                        committed,
                        durability: options.durability ?? 'default'
                    });
                }
            };

            let errorMessage = null;
            let receiptSeq = null;
            try {
                const receipt = await repo.createTab({
                    sessionId: fixture.FAST_SESSION_ID,
                    containerId: fixture.FAST_SESSION_ID,
                    url: 'https://fast-new.test/',
                    title: 'Fast relabel insert',
                    anchorLogicalId: fixture.fastNode(fixture.FAST_ANCHOR_INDEX).logicalId,
                    relation: 'after'
                });
                receiptSeq = receipt.seq;
                await receipt.materialized;
            } catch (error) {
                errorMessage = String((error && error.stack) || error);
            }
            const nodes = await store.readAll('nodes');
            const outboxRows = await store.readAll('exportOutbox');
            const journalRows = await store.readAll('opJournal');
            const session = await repo.getSession(fixture.FAST_SESSION_ID);
            const summary = fixture.summarizeFastFixture(nodes, outboxRows, journalRows);
            const journalTransactions = txLog.filter(entry => entry.mode === 'readwrite'
                && entry.names.includes('opJournal') && !entry.names.includes('nodes'));
            const materializationTransactions = txLog.filter(entry => entry.mode === 'readwrite'
                && entry.names.includes('nodes') && entry.names.includes('opJournal'));
            const result = {
                errorMessage,
                receiptSeq,
                strictDurabilitySupported: store.strictDurabilitySupported,
                journalTransactionCount: journalTransactions.length,
                journalTransactions,
                materializationTransactionCount: materializationTransactions.length,
                materializationTransactionsCommitted: materializationTransactions.length > 0
                    && materializationTransactions.every(entry => entry.committed),
                sessionRootItemCount: session ? session.rootItemCount : null,
                sessionLogicalTabCount: session ? session.logicalTabCount : null,
                ...summary
            };
            await pipeline.close();
            store.close();
            return result;
        }""",
        {"databaseName": database_name},
    )


def verify_relabel_atomicity_flow(result):
    assert result["errorMessage"] is None, result
    assert result["receiptSeq"] == 1, result
    assert result["journalTransactionCount"] == 1, result
    assert result["journalTransactions"][0]["committed"] is True, result
    assert result["journalTransactions"][0]["durability"] == "strict", result
    assert result["materializationTransactionCount"] == 1, result
    assert result["materializationTransactionsCommitted"] is True, result
    assert result["orderedIds"] == result["expectedIds"], result
    assert result["orderedCount"] == 701, result
    assert result["labelsPositiveSafe"] is True, result
    assert result["labelsUnique"] is True, result
    assert result["labelsStrictlyIncreasing"] is True, result
    assert result["existingRevisionsPreserved"] is True, result
    assert result["newNode"] is not None, result
    assert result["newNode"]["revision"] == 1, result
    assert result["newNode"]["title"] == "Fast relabel insert", result
    assert result["newNode"]["url"] == "https://fast-new.test/", result
    assert result["seededOutboxRowsUnchanged"] is True, result
    assert result["outboxRowCount"] == result["seededOutboxCount"] + 1, result
    assert result["newOutbox"] is not None, result
    assert result["newOutbox"]["dirtyContent"] is True, result
    assert result["newOutbox"]["dirtyPosition"] is True, result
    assert result["newOutbox"]["anchorLogicalId"] == "fast-node-0300", result
    assert result["newOutbox"]["positionRelation"] == "after", result
    assert result["sessionRootItemCount"] == 701, result
    assert result["sessionLogicalTabCount"] == 701, result
    assert result["journalRowsAfter"] == 0, result


def run_worker_crash_replay_flow(page, database_name, base_url):
    return page.evaluate(
        """async ({ databaseName, baseUrl }) => {
            const { LogicalStore } = await import('/src/core/logical-store.js');
            const { MutationPipeline } = await import('/src/core/mutation-pipeline.js');
            const { LogicalRepository } = await import('/src/core/logical-repository.js');
            const fixture = await import('/verify-relabel-atomicity-fixture.js');
            const worker = new Worker(`${baseUrl}/verify-relabel-atomicity-worker.js?db=${encodeURIComponent(databaseName)}`, { type: 'module' });
            const messages = [];
            let errorMessage = null;
            worker.onmessage = event => {
                messages.push(event.data);
                if (event.data && event.data.type === 'error') errorMessage = event.data.message;
            };
            worker.onerror = event => {
                errorMessage = `worker error: ${event.message || 'unknown'}`;
            };
            const started = Date.now();
            while (!messages.some(message => message.type === 'materialization-blocked')
                && errorMessage === null) {
                if (Date.now() - started > 15000) {
                    throw new Error(`Timed out waiting for worker materialization block: ${JSON.stringify(messages)} ${errorMessage || ''}`);
                }
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            if (errorMessage) throw new Error(errorMessage);
            const anchorId = fixture.fastNode(fixture.FAST_ANCHOR_INDEX).logicalId;
            const inspectStore = new LogicalStore({ databaseName });
            await inspectStore.open();
            const journalRowsBeforeKill = await inspectStore.readAll('opJournal');
            const anchorBeforeKill = await inspectStore.read('nodes', anchorId);
            const newBeforeKill = await inspectStore.read('nodes', fixture.FAST_NEW_ID);
            const nodesBeforeKill = await inspectStore.readAll('nodes');
            inspectStore.close();

            // Simulate a killed worker after the durable grouped journal commit but before materialization commits.
            worker.terminate();
            await new Promise(resolve => setTimeout(resolve, 100));

            const freshStore = new LogicalStore({ databaseName });
            await freshStore.open();
            const txLog = [];
            const originalRunTransaction = freshStore.runTransaction.bind(freshStore);
            freshStore.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                let committed = false;
                try {
                    const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                    committed = true;
                    return result;
                } finally {
                    txLog.push({ names: [...names], mode, committed });
                }
            };
            const freshPipeline = new MutationPipeline({ store: freshStore, maxBatchSize: 1 });
            await freshPipeline.init();
            const freshRepo = new LogicalRepository({
                store: freshStore,
                pipeline: freshPipeline,
                createUuid: () => 'unused-replay-id',
                clock: () => 123
            });
            await freshRepo.init();
            const nodesAfter = await freshStore.readAll('nodes');
            const outboxAfter = await freshStore.readAll('exportOutbox');
            const journalAfter = await freshStore.readAll('opJournal');
            const session = await freshRepo.getSession(fixture.FAST_SESSION_ID);
            const summary = fixture.summarizeFastFixture(nodesAfter, outboxAfter, journalAfter);
            const replayMaterializationTransactions = txLog.filter(entry => entry.mode === 'readwrite'
                && entry.names.includes('nodes') && entry.names.includes('opJournal'));
            const result = {
                messages,
                journalRowsBeforeKill,
                anchorBeforeKill,
                newBeforeKill,
                nodesBeforeKillCount: nodesBeforeKill.length,
                replayMaterializationTransactionCount: replayMaterializationTransactions.length,
                replayMaterializationTransactionsCommitted: replayMaterializationTransactions.length > 0
                    && replayMaterializationTransactions.every(entry => entry.committed),
                sessionRootItemCount: session ? session.rootItemCount : null,
                sessionLogicalTabCount: session ? session.logicalTabCount : null,
                ...summary
            };
            await freshPipeline.close();
            freshStore.close();
            return result;
        }""",
        {"databaseName": database_name, "baseUrl": base_url},
    )


def verify_worker_crash_replay_flow(result):
    message_types = [message.get("type") for message in result["messages"]]
    assert "materialization-blocked" in message_types, message_types
    assert "error" not in message_types, result["messages"]
    journal_rows = result["journalRowsBeforeKill"]
    assert len(journal_rows) == 2, result
    assert [row["seq"] for row in journal_rows] == [1, 2], result
    group_ids = [row.get("batchGroup") for row in journal_rows]
    assert all(isinstance(group_id, str) and group_id for group_id in group_ids), result
    assert group_ids[0] == group_ids[1], result
    for row in journal_rows:
        assert row["kind"] == "write-set", result
        assert len(row["writes"]) <= 100, result
    assert result["nodesBeforeKillCount"] == 700, result
    assert result["anchorBeforeKill"]["label"] == 301, result
    assert result["anchorBeforeKill"]["revision"] == 7, result
    assert result["newBeforeKill"] is None, result
    assert result["replayMaterializationTransactionCount"] == 1, result
    assert result["replayMaterializationTransactionsCommitted"] is True, result
    assert result["orderedIds"] == result["expectedIds"], result
    assert result["orderedCount"] == 701, result
    assert result["labelsPositiveSafe"] is True, result
    assert result["labelsUnique"] is True, result
    assert result["labelsStrictlyIncreasing"] is True, result
    assert result["existingRevisionsPreserved"] is True, result
    assert result["newNode"] is not None, result
    assert result["newNode"]["revision"] == 1, result
    assert result["seededOutboxRowsUnchanged"] is True, result
    assert result["outboxRowCount"] == result["seededOutboxCount"] + 1, result
    assert result["sessionRootItemCount"] == 701, result
    assert result["sessionLogicalTabCount"] == 701, result
    assert result["journalRowsAfter"] == 0, result


def write_evidence(artifacts_dir, evidence):
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / "verify_relabel_atomicity.json"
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
    artifacts_dir = Path(args.artifacts_dir) if args.artifacts_dir else TEMP_OPENCODE / f"verify-relabel-atomicity-{stamp}"
    profile_dir = Path(tempfile.mkdtemp(prefix=f"verify-relabel-atomicity-{stamp}-", dir=str(TEMP_OPENCODE)))
    database_suffix = f"{stamp}-{os.urandom(3).hex()}"
    database_names = {
        "relabelAtomicity": f"it-relabel-atomicity-{database_suffix}",
        "workerCrashReplay": f"it-relabel-worker-{database_suffix}",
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
    handler = partial(RelabelHarnessHandler, directory=str(REPO_ROOT))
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
                relabel_result = run_relabel_atomicity_flow(page, database_names["relabelAtomicity"])
                verify_relabel_atomicity_flow(relabel_result)
                evidence["flows"]["multiChunkRelabelAtomicity"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": relabel_result,
                }

                log_start = len(page_logs)
                flow_started = time.monotonic()
                crash_result = run_worker_crash_replay_flow(page, database_names["workerCrashReplay"], base_url)
                verify_worker_crash_replay_flow(crash_result)
                new_page_errors = [entry for entry in page_logs[log_start:] if entry.get("type") == "pageerror"]
                assert not new_page_errors, f"Unexpected pageerror during worker crash replay: {new_page_errors}"
                evidence["flows"]["workerCrashReplay"] = {
                    "durationMs": round((time.monotonic() - flow_started) * 1000, 2),
                    "result": crash_result,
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
    print("PASS: real Chromium IndexedDB unique-index atomic multi-chunk relabel and worker crash grouped replay")
    print(f"Evidence: {artifact_path}")
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned}, kept={args.keep_profile})")


if __name__ == "__main__":
    main()

"""Real Chromium end-to-end verification for LogicalRepository + BookmarkShadowCoordinator integration.

Copies production `src/` modules plus an external test page into a disposable unpacked extension under the supplied
(or default `%TEMP%/opencode`) artifacts directory, launches Chromium with a disposable profile, and drives the REAL
LogicalStore (unique IndexedDB database names), real MutationPipeline, real LogicalRepository, real BookmarkGateway,
real BookmarkShadowCoordinator/BookmarkImporter against the REAL chrome.bookmarks API.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


class RepositoryShadowVerification:
    """Open the isolated extension page, execute browser scenarios, and retain serializable evidence."""

    def __init__(self, context, artifacts, extension, profile, executable):
        self.context = context
        self.artifacts = artifacts
        self.extension = extension
        self.profile = profile
        self.executable = executable
        self.evidence = {
            "extension_path": str(extension),
            "isolated_profile": str(profile),
            "executable": executable or "Playwright bundled Chromium",
            "script_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        }
        self.page = None
        self.result = None

    def open_test_page(self):
        worker = self.context.service_workers[0] if self.context.service_workers else self.context.wait_for_event("serviceworker")
        extension_id = urlparse(worker.url).netloc
        self.evidence["extension_id"] = extension_id
        self.evidence["chromium"] = self.context.browser.version
        self.page = self.context.new_page()
        self.page.on("console", lambda message: print(f"[page:{message.type}] {message.text}", flush=True))
        self.page.goto(f"chrome-extension://{extension_id}/repository-shadow-test.html")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if self.page.evaluate("() => window.repositoryShadowReady === true"):
                break
            time.sleep(0.025)
        else:
            raise RuntimeError("Timed out waiting for repository-shadow test page module")
        page_error = self.page.evaluate("() => window.repositoryShadowError || null")
        if page_error:
            raise RuntimeError(f"repository-shadow test page failed to load: {page_error}")

    def run(self):
        self.open_test_page()
        self.result = self.page.evaluate(TEST_SCRIPT)
        self.evidence.update(self.result)
        (self.artifacts / "evidence.json").write_text(json.dumps(self.evidence, indent=2), encoding="utf-8")
        print(f"Extension: {self.extension}", flush=True)
        print(f"Isolated profile: {self.profile}", flush=True)
        print(f"Chromium: {self.evidence['chromium']} ({self.evidence['executable']})", flush=True)
        print(f"Repository+Shadow browser checks passed: {self.result['passed']}/{self.result['total']}", flush=True)
        for scenario in self.result.get("scenarios", []):
            print(f"PASS {scenario['name']}: {scenario['checks']} checks", flush=True)


TEST_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>InfiniTabs repository-shadow verification</title></head>
<body>
<script type="module" src="./repository-shadow-test.js"></script>
</body>
</html>
"""

TEST_MODULE = """try {
    const [gatewayMod, shadowMod, importerMod, storeMod, pipelineMod, repoMod, labelsMod] = await Promise.all([
        import('./core/bookmark-gateway.js'),
        import('./core/bookmark-shadow.js'),
        import('./core/bookmark-importer.js'),
        import('./core/logical-store.js'),
        import('./core/mutation-pipeline.js'),
        import('./core/logical-repository.js'),
        import('./core/order-labels.js')
    ]);
    window.repositoryShadowTest = {
        BookmarkGateway: gatewayMod.BookmarkGateway,
        BookmarkShadowCoordinator: shadowMod.BookmarkShadowCoordinator,
        computeBookmarkOrderHash: shadowMod.computeBookmarkOrderHash,
        BookmarkImporter: importerMod.BookmarkImporter,
        LogicalStore: storeMod.LogicalStore,
        MutationPipeline: pipelineMod.MutationPipeline,
        LogicalRepository: repoMod.LogicalRepository,
        LABEL_GAP: labelsMod.LABEL_GAP
    };
    window.repositoryShadowReady = true;
} catch (error) {
    window.repositoryShadowError = String(error && error.stack || error);
    window.repositoryShadowReady = true;
}
"""

TEST_SCRIPT = r"""
async () => {
    const {
        BookmarkGateway,
        BookmarkShadowCoordinator,
        BookmarkImporter,
        LogicalStore,
        MutationPipeline,
        LogicalRepository
    } = window.repositoryShadowTest;
    const checks = [];
    const scenarios = [];
    const evidence = {};
    const check = (name, condition, detail) => {
        if (!condition) throw new Error(`CHECK FAILED: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
        checks.push(name);
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (predicate, label, timeout = 10000) => {
        const deadline = performance.now() + timeout;
        while (performance.now() < deadline) {
            const value = await predicate();
            if (value) return value;
            await sleep(20);
        }
        throw new Error(`Timed out waiting for: ${label}`);
    };

    // Count BookmarkGateway calls through a Proxy around the real chrome.bookmarks API.
    const counts = {};
    const countedMethods = new Set(['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree']);
    const countedBookmarks = new Proxy(chrome.bookmarks, {
        get(target, property) {
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            if (!countedMethods.has(property)) return value.bind(target);
            return (...args) => {
                counts[property] = (counts[property] || 0) + 1;
                return value.apply(target, args);
            };
        }
    });
    const resetCounts = () => {
        for (const key of Object.keys(counts)) delete counts[key];
    };
    const writeCalls = () => ['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counts[key] || 0), 0);
    const totalCalls = () => Object.values(counts).reduce((sum, value) => sum + value, 0);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: countedBookmarks } });

    class FakeTimers {
        constructor() { this.nextId = 1; this.timers = new Map(); }
        setTimeout(fn, delay = 0) {
            if (delay <= 0) { queueMicrotask(fn); return -1; }
            const id = this.nextId++;
            this.timers.set(id, { fn, delay });
            return id;
        }
        clearTimeout(id) { if (id !== -1) this.timers.delete(id); }
    }

    const deleteDb = name => new Promise(resolve => {
        try {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = () => resolve();
            request.onerror = () => resolve();
            request.onblocked = () => resolve();
        } catch { resolve(); }
    });

    const removeTreeOrBookmark = async id => {
        try { await chrome.bookmarks.removeTree(id); return; } catch { /* maybe a bookmark */ }
        try { await chrome.bookmarks.remove(id); } catch { /* already gone */ }
    };
    const cleanupAllBookmarks = async () => {
        for (const rootId of ['1', '2', '3']) {
            let children = [];
            try { children = await chrome.bookmarks.getChildren(rootId); } catch { children = []; }
            for (const child of children) await removeTreeOrBookmark(child.id);
        }
    };

    const materialize = async receipt => { await receipt.materialized; return receipt.value; };
    const createSession = async (repo, name) => {
        const receipt = await repo.createSession({ name });
        await receipt.materialized;
        return receipt.value;
    };
    const createTab = async (repo, sessionId, containerId, url, title, extra = {}) => {
        const receipt = await repo.createTab({ sessionId, containerId, url, title, ...extra });
        await receipt.materialized;
        return receipt.value;
    };
    const createGroup = async (repo, sessionId, containerId, name, color, extra = {}) => {
        const receipt = await repo.createGroup({ sessionId, containerId, name, color, ...extra });
        await receipt.materialized;
        return receipt.value;
    };
    const orderedLogicalIds = async (repo, containerId) => {
        const nodes = await repo.store.readAll('nodes');
        return nodes.filter(node => node.containerId === containerId)
            .sort((left, right) => left.label - right.label)
            .map(node => node.logicalId);
    };
    const findRoot = async () => {
        const children = await chrome.bookmarks.getChildren('1');
        return children.find(child => child.url == null && child.title === 'InfiniTabs Sessions') || null;
    };
    const findFolderByTitle = async (parentId, title) => {
        const children = await chrome.bookmarks.getChildren(parentId);
        return children.find(child => child.url == null && child.title === title) || null;
    };
    const bookmarkExists = async id => {
        try { await chrome.bookmarks.get(id); return true; } catch { return false; }
    };
    const bookmarkTreeShape = node => ({
        id: node.id,
        parentId: node.parentId,
        title: node.title,
        url: node.url,
        children: Array.isArray(node.children) ? node.children.map(bookmarkTreeShape) : undefined
    });
    const collectBookmarkSubtreeIds = async rootId => {
        const [root] = await chrome.bookmarks.getSubTree(rootId);
        const ids = new Set();
        const visit = node => {
            ids.add(node.id);
            for (const child of node.children || []) visit(child);
        };
        visit(root);
        return ids;
    };
    // Temporarily records gateway write method targets/destinations so a scenario can assert no-write zones.
    const spyGatewayWrites = () => {
        const calls = [];
        const originals = {};
        for (const method of ['create', 'update', 'move', 'remove']) {
            originals[method] = gateway[method];
            const original = originals[method].bind(gateway);
            gateway[method] = async (...args) => {
                const first = args[0];
                const targetId = typeof first === 'string' ? first : (first && first.id) || null;
                const details = typeof first === 'string' ? (args[1] || null) : first;
                calls.push({ method, targetId, parentId: details ? details.parentId || null : null });
                return original(...args);
            };
        }
        return {
            calls,
            restore() {
                for (const method of Object.keys(originals)) gateway[method] = originals[method];
            }
        };
    };

    const createEnv = async prefix => {
        const databaseName = `infinitabs-repo-shadow-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const store = new LogicalStore({ databaseName });
        const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
        let counter = 0;
        const clock = (() => { let now = 1790000000000; return () => ++now; })();
        const repo = new LogicalRepository({
            store,
            pipeline,
            cacheSize: 64,
            createUuid: () => `${prefix}-${String(++counter).padStart(6, '0')}`,
            clock
        });
        await repo.init();
        const timers = new FakeTimers();
        const coordinator = new BookmarkShadowCoordinator({ gateway, domain: repo, shadowStore: store, timers, clock });
        const importer = new BookmarkImporter({
            gateway,
            domain: repo,
            shadowStore: store,
            now: clock,
            createUuid: () => `${prefix}-imp-${String(++counter).padStart(6, '0')}`
        });
        return {
            databaseName, store, pipeline, repo, coordinator, importer, timers, clock,
            async dispose({ disposeCoordinator = true, deleteDatabase = true } = {}) {
                if (disposeCoordinator) await coordinator.dispose();
                await pipeline.close();
                store.close();
                if (deleteDatabase) await deleteDb(databaseName);
            }
        };
    };
    const withEnv = async (prefix, fn) => {
        const env = await createEnv(prefix);
        try {
            return await fn(env);
        } finally {
            await env.dispose();
        }
    };
    const waitForInbox = (store, predicate, label) => waitFor(async () => {
        const rows = await store.readAll('bookmarkInbox');
        return rows.some(predicate) ? rows : null;
    }, label);

    const scenario = async (name, fn) => {
        const start = checks.length;
        await cleanupAllBookmarks();
        try {
            await fn();
        } finally {
            await cleanupAllBookmarks();
        }
        scenarios.push({ name, checks: checks.length - start });
    };

    await scenario('1-initial-mirror-real-repository-real-indexeddb', async () => {
        let env = await createEnv('mirror');
        let repo = env.repo;
        const work = await createSession(repo, 'Work');
        const personal = await createSession(repo, 'Personal');
        const tabA = await createTab(repo, work.sessionId, work.sessionId, 'https://work-a.example/', 'Work A');
        const group = await createGroup(repo, work.sessionId, work.sessionId, 'Dev', 'blue');
        const tabG = await createTab(repo, work.sessionId, group.logicalId, 'https://dev-inner.example/', 'Dev Inner');
        const tabP = await createTab(repo, personal.sessionId, personal.sessionId, 'https://personal.example/', 'Personal Tab');
        await env.coordinator.init();
        const status = await env.coordinator.flushNow();
        check('clean flush status', status.lastError === null && status.pendingOutboxCount === 0, status);
        const root = await findRoot();
        check('InfiniTabs root folder created', Boolean(root));
        const sessionFolders = await chrome.bookmarks.getChildren(root.id);
        check('two session subfolders in order', sessionFolders.length === 2 && sessionFolders.map(folder => folder.title).join('|') === 'Work|Personal', sessionFolders.map(folder => folder.title));
        const workFolder = sessionFolders.find(folder => folder.title === 'Work');
        const personalFolder = sessionFolders.find(folder => folder.title === 'Personal');
        const links = await env.store.readAll('shadowLinks');
        const workChildren = await chrome.bookmarks.getChildren(workFolder.id);
        check('work root children order and mapping', workChildren.length === 2
            && workChildren[0].id === links.find(link => link.logicalId === tabA.logicalId).bookmarkId
            && workChildren[1].title === 'Dev [blue]'
            && workChildren[1].id === links.find(link => link.logicalId === group.logicalId).bookmarkId, workChildren);
        const groupChildren = await chrome.bookmarks.getChildren(workChildren[1].id);
        check('group child mapped inside group folder', groupChildren.length === 1
            && groupChildren[0].id === links.find(link => link.logicalId === tabG.logicalId).bookmarkId
            && groupChildren[0].url === 'https://dev-inner.example/');
        const personalChildren = await chrome.bookmarks.getChildren(personalFolder.id);
        check('personal session tab mapped', personalChildren.length === 1 && personalChildren[0].id === links.find(link => link.logicalId === tabP.logicalId).bookmarkId);
        const containers = await env.store.readAll('shadowContainers');
        check('shadowContainers map sessions and group', containers.length === 3
            && containers.find(container => container.containerId === work.sessionId).bookmarkContainerId === workFolder.id
            && containers.find(container => container.containerId === group.logicalId).bookmarkContainerId === workChildren[1].id
            && containers.find(container => container.containerId === personal.sessionId).bookmarkContainerId === personalFolder.id);
        check('outbox empty after clean mirror', (await env.store.readAll('exportOutbox')).length === 0);
        const logicalIdsBefore = (await env.store.readAll('nodes')).map(node => node.logicalId).sort();
        check('logical IDs are UUID-style repository IDs', logicalIdsBefore.every(id => /^mirror-\d{6}$/.test(id)), logicalIdsBefore);
        const folderIdsBefore = sessionFolders.map(folder => folder.id).join('|');
        // Reload: close pipeline/store, reopen the same real IndexedDB database with a fresh repository + coordinator.
        await env.dispose({ disposeCoordinator: true, deleteDatabase: false });
        const reopenedStore = new LogicalStore({ databaseName: env.databaseName });
        const reopenedPipeline = new MutationPipeline({ store: reopenedStore, maxBatchSize: 64 });
        let reloadCounter = 0;
        const reloadedRepo = new LogicalRepository({
            store: reopenedStore,
            pipeline: reopenedPipeline,
            cacheSize: 64,
            createUuid: () => `reload-${String(++reloadCounter).padStart(6, '0')}`,
            clock: () => 1790000001000 + reloadCounter++
        });
        await reloadedRepo.init();
        const reloadedCoordinator = new BookmarkShadowCoordinator({
            gateway, domain: reloadedRepo, shadowStore: reopenedStore, timers: new FakeTimers(), clock: () => 1790000002000
        });
        await reloadedCoordinator.init();
        resetCounts();
        await reloadedCoordinator.flushNow();
        check('reloaded flush performs zero bookmark writes', writeCalls() === 0, counts);
        check('logical IDs unchanged after reload/flush', JSON.stringify((await reopenedStore.readAll('nodes')).map(node => node.logicalId).sort()) === JSON.stringify(logicalIdsBefore));
        check('bookmark folder IDs/order unchanged after reload/flush', (await chrome.bookmarks.getChildren(root.id)).map(folder => folder.id).join('|') === folderIdsBefore);
        await reloadedCoordinator.dispose();
        await reopenedPipeline.close();
        reopenedStore.close();
        await deleteDb(env.databaseName);
    });

    await scenario('2-navigation-live-and-unmount-update-in-place-real-repository', async () => {
        await withEnv('navigation', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'Navigation');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://initial.example/', 'Initial');
            const attach = await repo.attachLive({ nativeTabId: 101, windowId: 1, groupId: -1, url: 'https://initial.example/', title: 'Initial', index: 0 }, tab.logicalId);
            await attach.materialized;
            await coordinator.init();
            await coordinator.flushNow();
            const linkBefore = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId);
            const bookmarkId = linkBefore.bookmarkId;
            const nav = await repo.updateTabMetadata(tab.logicalId, { url: 'https://navigated.example/', title: 'Navigated' });
            await nav.materialized;
            await coordinator.flushNow();
            const afterNav = (await chrome.bookmarks.get(bookmarkId))[0];
            check('live navigation updates existing bookmark in place with same ID', afterNav.id === bookmarkId && afterNav.url === 'https://navigated.example/' && afterNav.title === 'Navigated', afterNav);
            const linkAfterNav = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId);
            check('shadow base updated after navigation', linkAfterNav.baseUrl === 'https://navigated.example/' && linkAfterNav.baseTitle === 'Navigated');
            const detach = await repo.detachLive(101);
            await detach.materialized;
            const unmountEdit = await repo.updateTabMetadata(tab.logicalId, { url: 'https://after-unmount.example/', title: 'After unmount' });
            await unmountEdit.materialized;
            await coordinator.flushNow();
            const afterUnmount = (await chrome.bookmarks.get(bookmarkId))[0];
            check('unmount-style metadata update keeps bookmark identity and updates content', afterUnmount.id === bookmarkId && afterUnmount.url === 'https://after-unmount.example/' && afterUnmount.title === 'After unmount', afterUnmount);
            check('outbox empty after metadata updates', (await store.readAll('exportOutbox')).length === 0);
        });
    });

    await scenario('3-concurrent-domain-mutations-during-delayed-bookmark-write-real-pipeline', async () => {
        await withEnv('concurrent', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'Concurrent');
            const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
            const tabB = await createTab(repo, session.sessionId, session.sessionId, 'https://b.example/', 'B');
            await coordinator.init();
            await coordinator.flushNow();
            const links = await store.readAll('shadowLinks');
            const linkA = links.find(link => link.logicalId === tabA.logicalId);
            const linkB = links.find(link => link.logicalId === tabB.logicalId);
            const firstEdit = await repo.updateTabMetadata(tabA.logicalId, { title: 'Edit 1', url: 'https://edit1.example/' });
            await firstEdit.materialized;
            const firstOutbox = (await store.readAll('exportOutbox')).find(row => row.logicalId === tabA.logicalId);
            let resolveUpdateGate; const updateGate = new Promise(resolve => { resolveUpdateGate = resolve; });
            let resolveUpdateStarted; const updateStarted = new Promise(resolve => { resolveUpdateStarted = resolve; });
            const originalUpdate = gateway.update.bind(gateway);
            let intercepted = false;
            gateway.update = async (id, changes) => {
                if (id === linkA.bookmarkId && !intercepted) {
                    intercepted = true;
                    resolveUpdateStarted();
                    await updateGate;
                }
                return originalUpdate(id, changes);
            };
            let resolveAckGate; const ackGate = new Promise(resolve => { resolveAckGate = resolve; });
            let resolveAckEntered; const ackEntered = new Promise(resolve => { resolveAckEntered = resolve; });
            const originalRunExclusive = repo.runExclusive.bind(repo);
            let wrappedFirstExclusive = true;
            repo.runExclusive = async fn => {
                if (!wrappedFirstExclusive) return originalRunExclusive(fn);
                wrappedFirstExclusive = false;
                return originalRunExclusive(async () => {
                    resolveAckEntered();
                    await ackGate;
                    return fn();
                });
            };
            const flushPromise = coordinator.flushNow();
            await updateStarted;
            const secondEdit = await repo.updateTabMetadata(tabA.logicalId, { title: 'Edit 2', url: 'https://edit2.example/' });
            await secondEdit.materialized;
            const moveB = await repo.moveNodes([tabB.logicalId], session.sessionId, { anchorLogicalId: tabA.logicalId, relation: 'before' });
            await moveB.materialized;
            const secondOutbox = (await store.readAll('exportOutbox')).find(row => row.logicalId === tabA.logicalId);
            check('newer outbox row has higher seq', secondOutbox.seq > firstOutbox.seq);
            check('moved tab outbox row exists', (await store.readAll('exportOutbox')).some(row => row.logicalId === tabB.logicalId && row.dirtyPosition));
            resolveUpdateGate();
            await ackEntered;
            let duringAckSettled = false;
            const duringAckReceiptPromise = repo.updateTabMetadata(tabB.logicalId, { title: 'During ack', url: 'https://during-ack.example/' });
            duringAckReceiptPromise.then(() => { duringAckSettled = true; }, () => { duringAckSettled = true; });
            await sleep(30);
            check('domain.runExclusive blocks later repository planning/materialization during ack', duringAckSettled === false);
            resolveAckGate();
            await flushPromise;
            gateway.update = originalUpdate;
            const duringAckReceipt = await duringAckReceiptPromise;
            await duringAckReceipt.materialized;
            const afterFirstFlushOutbox = await store.readAll('exportOutbox');
            check('newer outbox row for A survives earlier ack with same seq', afterFirstFlushOutbox.find(row => row.logicalId === tabA.logicalId)?.seq === secondOutbox.seq, afterFirstFlushOutbox);
            check('first pass wrote the content it loaded', (await chrome.bookmarks.get(linkA.bookmarkId))[0].title === 'Edit 1');
            const secondFlush = await coordinator.flushNow();
            check('second flush clean', secondFlush.lastError === null && secondFlush.pendingOutboxCount === 0, secondFlush);
            const bookmarkAFinal = (await chrome.bookmarks.get(linkA.bookmarkId))[0];
            check('second flush converged content in place', bookmarkAFinal.id === linkA.bookmarkId && bookmarkAFinal.title === 'Edit 2' && bookmarkAFinal.url === 'https://edit2.example/', bookmarkAFinal);
            const sessionFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId).bookmarkContainerId;
            const finalChildren = await chrome.bookmarks.getChildren(sessionFolder);
            check('move B before A converged order', JSON.stringify(finalChildren.map(child => child.id)) === JSON.stringify([linkB.bookmarkId, linkA.bookmarkId]), finalChildren.map(child => child.id));
            check('B title from during-ack mutation exported', (await chrome.bookmarks.get(linkB.bookmarkId))[0].title === 'During ack');
            check('outbox empty after second flush', (await store.readAll('exportOutbox')).length === 0);
            check('own writes produce zero pending conflicts', (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0);
            check('logical IDs stable after concurrent mutations', JSON.stringify((await store.readAll('nodes')).map(node => node.logicalId).sort()) === JSON.stringify([tabA.logicalId, tabB.logicalId].sort()));
        });
    });

    await scenario('4-disable-reenable-real-pipeline-zero-calls-while-disabled', async () => {
        await withEnv('disable', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'Disable');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://initial.example/', 'Initial');
            await coordinator.init();
            await coordinator.flushNow();
            const link = (await store.readAll('shadowLinks')).find(candidate => candidate.logicalId === tab.logicalId);
            await coordinator.setEnabled(false);
            resetCounts();
            const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'Local newest', url: 'https://local-newest.example/' });
            await edit.materialized;
            const newTab = await createTab(repo, session.sessionId, session.sessionId, 'https://created-disabled.example/', 'Created disabled');
            await coordinator.flushNow();
            await coordinator.reconcileInboxNow();
            check('disabled coordinator makes zero chrome.bookmarks calls', totalCalls() === 0, counts);
            const disabledOutbox = await store.readAll('exportOutbox');
            check('disabled local writes materialize outbox rows', disabledOutbox.some(row => row.logicalId === tab.logicalId) && disabledOutbox.some(row => row.logicalId === newTab.logicalId));
            check('bookmark stays stale while disabled', (await chrome.bookmarks.get(link.bookmarkId))[0].title === 'Initial');
            await chrome.bookmarks.update(link.bookmarkId, { title: 'Stale external', url: 'https://stale.example/' });
            await sleep(120);
            resetCounts();
            await coordinator.setEnabled(true);
            const reenabled = (await chrome.bookmarks.get(link.bookmarkId))[0];
            check('re-enable exports latest IDB state in place to existing bookmark', reenabled.id === link.bookmarkId && reenabled.title === 'Local newest' && reenabled.url === 'https://local-newest.example/', reenabled);
            const createdLink = (await store.readAll('shadowLinks')).find(candidate => candidate.logicalId === newTab.logicalId);
            check('new tab created while disabled exported on re-enable', Boolean(createdLink)
                && (await chrome.bookmarks.get(createdLink.bookmarkId))[0].url === 'https://created-disabled.example/');
            check('outbox empty after re-enable', (await store.readAll('exportOutbox')).length === 0);
            const node = await repo.getNode(tab.logicalId);
            check('stale bookmark never overwrote newer IDB', node.title === 'Local newest' && node.url === 'https://local-newest.example/', node);
            check('re-enable issued bookmark writes', writeCalls() > 0, counts);
        });
    });

    await scenario('5-external-edit-unmounted-imports-live-records-conflict-real-repository', async () => {
        await withEnv('external', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'External');
            const unmounted = await createTab(repo, session.sessionId, session.sessionId, 'https://unmounted.example/', 'Unmounted');
            const live = await createTab(repo, session.sessionId, session.sessionId, 'https://live.example/', 'Live');
            const attach = await repo.attachLive({ nativeTabId: 501, windowId: 1, groupId: -1, url: 'https://live.example/', title: 'Live', index: 0 }, live.logicalId);
            await attach.materialized;
            await coordinator.init();
            await coordinator.flushNow();
            const links = await store.readAll('shadowLinks');
            const unmountedLink = links.find(link => link.logicalId === unmounted.logicalId);
            const liveLink = links.find(link => link.logicalId === live.logicalId);
            await chrome.bookmarks.update(unmountedLink.bookmarkId, { title: 'External unmounted', url: 'https://external-unmounted.example/' });
            await waitForInbox(store, row => row.key === `node:${unmountedLink.bookmarkId}` && row.dirtyContent, 'unmounted changed inbox row');
            await env.coordinator._inboxQueue;
            await coordinator.reconcileInboxNow();
            const nodeAfter = await repo.getNode(unmounted.logicalId);
            check('unmounted external edit imported into real IDB', nodeAfter.title === 'External unmounted' && nodeAfter.url === 'https://external-unmounted.example/', nodeAfter);
            check('external import creates no outbox row', (await store.readAll('exportOutbox')).length === 0);
            const linkAfter = (await store.readAll('shadowLinks')).find(link => link.logicalId === unmounted.logicalId);
            check('shadow base and revision follow external import', linkAfter.baseTitle === 'External unmounted' && linkAfter.baseUrl === 'https://external-unmounted.example/' && linkAfter.lastExportedRevision === nodeAfter.revision, linkAfter);
            const liveBefore = await repo.getNode(live.logicalId);
            const liveLinksBefore = await repo.getLiveLinksForLogical(live.logicalId);
            await chrome.bookmarks.update(liveLink.bookmarkId, { title: 'External live', url: 'https://external-live.example/' });
            await waitForInbox(store, row => row.key === `node:${liveLink.bookmarkId}` && row.dirtyContent, 'live changed inbox row');
            await env.coordinator._inboxQueue;
            await coordinator.reconcileInboxNow();
            const liveAfter = await repo.getNode(live.logicalId);
            check('live node never auto-imported or navigated', liveAfter.title === liveBefore.title && liveAfter.url === liveBefore.url, liveAfter);
            check('live attachment state unchanged', JSON.stringify(await repo.getLiveLinksForLogical(live.logicalId)) === JSON.stringify(liveLinksBefore));
            const conflicts = (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending' && conflict.type === 'content');
            check('live external edit records pending content conflict', conflicts.length === 1 && conflicts[0].logicalId === live.logicalId && conflicts[0].externalSnapshot.title === 'External live', conflicts);
            check('external bookmark value retained pending resolution', (await chrome.bookmarks.get(liveLink.bookmarkId))[0].url === 'https://external-live.example/');
            check('no outbox rows from live external edit', (await store.readAll('exportOutbox')).length === 0);
        });
    });

    await scenario('6-external-reorder-during-local-edit-reconciles-clean-order', async () => {
        await withEnv('reorder', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'Reorder');
            const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
            const tabB = await createTab(repo, session.sessionId, session.sessionId, 'https://b.example/', 'B');
            const tabC = await createTab(repo, session.sessionId, session.sessionId, 'https://c.example/', 'C');
            await coordinator.init();
            await coordinator.flushNow();
            const links = await store.readAll('shadowLinks');
            const bmA = links.find(link => link.logicalId === tabA.logicalId).bookmarkId;
            const bmB = links.find(link => link.logicalId === tabB.logicalId).bookmarkId;
            const bmC = links.find(link => link.logicalId === tabC.logicalId).bookmarkId;
            const sessionFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId).bookmarkContainerId;
            check('baseline bookmark order A,B,C', JSON.stringify((await chrome.bookmarks.getChildren(sessionFolder)).map(child => child.id)) === JSON.stringify([bmA, bmB, bmC]));
            await chrome.bookmarks.move(bmC, { parentId: sessionFolder, index: 0 });
            await waitForInbox(store, row => row.key === `container:${sessionFolder}` && row.dirtyReorder, 'container reorder inbox row');
            const editC = await repo.updateTabMetadata(tabC.logicalId, { title: 'C edited', url: 'https://c-edited.example/' });
            await editC.materialized;
            const moveC = await repo.moveNodes([tabC.logicalId], session.sessionId, { anchorLogicalId: tabA.logicalId, relation: 'after' });
            await moveC.materialized;
            check('IDB order reflects local C after A intent', JSON.stringify(await orderedLogicalIds(repo, session.sessionId)) === JSON.stringify([tabA.logicalId, tabC.logicalId, tabB.logicalId]));
            await coordinator.flushNow();
            const finalBookmarks = await chrome.bookmarks.getChildren(sessionFolder);
            check('clean items follow external order while local dirty C respects local intent', JSON.stringify(finalBookmarks.map(child => child.id)) === JSON.stringify([bmA, bmC, bmB]), finalBookmarks.map(child => child.id));
            const cBookmark = (await chrome.bookmarks.get(bmC))[0];
            check('local dirty content exported for C', cBookmark.title === 'C edited' && cBookmark.url === 'https://c-edited.example/', cBookmark);
            check('no lost outbox and no residual rows', (await store.readAll('exportOutbox')).length === 0);
            check('no pending conflicts after order merge', (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0);
            const resolvedOrderMerges = (await store.readAll('shadowConflicts')).filter(conflict => conflict.type === 'folder' && conflict.status === 'resolved');
            check('order merge recorded resolved folder conflict', resolvedOrderMerges.length >= 1, resolvedOrderMerges);
        });
    });

    await scenario('7-cint-session-delete-logical-and-reimport-stale-tombstone-real-idb', async () => {
        // Part A: session-folder delete-logical with still-existing folder, external child addition and real cleanup.
        await withEnv('cint-delete', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'DeleteMe');
            const group = await createGroup(repo, session.sessionId, session.sessionId, 'Doomed', 'red');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://delete-me.example/', 'DeleteMe tab');
            const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://group-tab.example/', 'Group tab');
            await coordinator.init();
            await coordinator.flushNow();
            const root = await findRoot();
            const sessionContainer = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId);
            const sessionFolderId = sessionContainer.bookmarkContainerId;
            const links = await store.readAll('shadowLinks');
            const groupLink = links.find(link => link.logicalId === group.logicalId);
            const tabLink = links.find(link => link.logicalId === tab.logicalId);
            const groupTabLink = links.find(link => link.logicalId === groupTab.logicalId);
            const externalBookmark = await gateway.create({ parentId: sessionFolderId, title: 'External keep', url: 'https://external-keep.example/' });
            await store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
                tx.put('shadowConflicts', {
                    conflictId: 'session-delete-conflict', type: 'session-folder', logicalId: session.sessionId, bookmarkId: sessionFolderId,
                    localSnapshot: { containerId: session.sessionId }, externalSnapshot: { removed: true }, baseSnapshot: sessionContainer,
                    createdAt: 1000, status: 'pending'
                });
            });
            const resolved = await coordinator.resolveConflict('session-delete-conflict', 'delete-logical', { confirmed: true });
            check('session-folder delete-logical resolved', resolved.status === 'resolved');
            check('session and logical nodes deleted from real IDB', (await repo.getSession(session.sessionId)) === null
                && (await repo.getNode(tab.logicalId)) === null && (await repo.getNode(group.logicalId)) === null);
            check('session bookmarks and folders removed', !(await bookmarkExists(tabLink.bookmarkId))
                && !(await bookmarkExists(groupTabLink.bookmarkId)) && !(await bookmarkExists(groupLink.bookmarkId)) && !(await bookmarkExists(sessionFolderId)));
            const preservedExternal = (await chrome.bookmarks.get(externalBookmark.id))[0];
            check('external addition preserved and moved to parent root', preservedExternal.parentId === root.id, preservedExternal);
            check('no tombstones or outbox rows survive confirmed session delete-logical', (await store.readAll('exportOutbox')).length === 0);
            check('session shadow links/containers cleaned', (await store.readAll('shadowLinks')).length === 0 && (await store.readAll('shadowContainers')).length === 0);
            await coordinator.flushNow();
            await coordinator.flushNow();
            check('repeated flush does not recreate deleted session folder', !(await bookmarkExists(sessionFolderId)) && (await store.readAll('exportOutbox')).length === 0);
        });
        // Part B: local delete tombstone + fresh re-import/takeover remap of same bookmark + injected stale defense row.
        await withEnv('cint-reimport', async env => {
            const { repo, store, coordinator, importer } = env;
            const session = await createSession(repo, 'Original');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://witness.example/', 'Witness');
            await coordinator.init();
            await coordinator.flushNow();
            const sessionFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId).bookmarkContainerId;
            const oldLink = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId);
            const bookmarkId = oldLink.bookmarkId;
            const deletion = await repo.deleteNodes([tab.logicalId]);
            await deletion.materialized;
            const tombstone = await store.read('exportOutbox', tab.logicalId);
            check('real repository deleteNodes creates delete tombstone carrying mapped bookmarkId', tombstone.operation === 'delete' && tombstone.bookmarkId === bookmarkId, tombstone);
            const other = await createSession(repo, 'Target');
            const restored = await importer.restoreSession({ sessionId: other.sessionId, bookmarkFolderId: sessionFolder, confirmed: true, allowTakeover: true });
            check('restore/takeover remaps bookmark to new logical node', restored.sessionId === other.sessionId);
            const newLink = (await store.readAll('shadowLinks')).find(link => link.bookmarkId === bookmarkId);
            check('fresh shadow link uses new logicalId', Boolean(newLink) && newLink.logicalId !== tab.logicalId, newLink);
            check('stale tombstone cleared before any flush', (await store.read('exportOutbox', tab.logicalId)) === undefined && (await store.read('exportOutbox', newLink.logicalId)) === undefined);
            await coordinator.flushNow();
            await coordinator.flushNow();
            check('re-imported bookmark survives repeated flush', (await bookmarkExists(bookmarkId)) && (await chrome.bookmarks.get(bookmarkId))[0].url === 'https://witness.example/');
            check('new shadow link intact after flush', (await store.readAll('shadowLinks')).find(link => link.bookmarkId === bookmarkId).logicalId === newLink.logicalId);
            check('outbox empty after re-import flush', (await store.readAll('exportOutbox')).length === 0);
            await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
                tx.put('exportOutbox', {
                    logicalId: 'stale-deleted-logical', seq: 999999, operation: 'delete', nodeKind: 'tab', bookmarkId,
                    dirtyContent: false, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
                    tombstone: { title: 'Witness', url: 'https://witness.example/', parentBookmarkId: sessionFolder }, revision: 9
                });
            });
            await coordinator.flushNow();
            await coordinator.flushNow();
            check('stale injected tombstone never deletes reassigned bookmark or strips new link',
                (await bookmarkExists(bookmarkId)) && (await store.readAll('shadowLinks')).find(link => link.bookmarkId === bookmarkId).logicalId === newLink.logicalId);
            check('stale injected tombstone acknowledged conditionally', (await store.read('exportOutbox', 'stale-deleted-logical')) === undefined && (await store.readAll('exportOutbox')).length === 0);
        });
    });

    await scenario('8-brand-new-empty-session-mirrored-real-repository-real-idb', async () => {
        await withEnv('empty', async env => {
            const { repo, store, coordinator } = env;
            await coordinator.init();
            const fresh = await createSession(repo, 'Fresh Session');
            check('empty session creates no outbox rows', (await store.readAll('exportOutbox')).length === 0);
            await coordinator.flushNow();
            const root = await findRoot();
            check('root folder created for empty session mirror', Boolean(root));
            const sessionFolder = await findFolderByTitle(root.id, 'Fresh Session');
            check('empty session subfolder created on flush', Boolean(sessionFolder) && (await chrome.bookmarks.getChildren(sessionFolder.id)).length === 0);
            const container = await store.read('shadowContainers', fresh.sessionId);
            check('shadowContainers maps empty session folder with null baseOrderHash', container && container.bookmarkContainerId === sessionFolder.id && container.status === 'ok' && container.baseOrderHash === null, container);
            const tab = await createTab(repo, fresh.sessionId, fresh.sessionId, 'https://fresh-tab.example/', 'Fresh tab');
            await coordinator.flushNow();
            const sessionChildren = await chrome.bookmarks.getChildren(sessionFolder.id);
            check('tab created later exports inside new session folder, not bar/root', sessionChildren.length === 1 && sessionChildren[0].url === 'https://fresh-tab.example/'
                && (await chrome.bookmarks.getChildren(root.id)).length === 1
                && !(await chrome.bookmarks.getChildren('1')).some(child => child.url === 'https://fresh-tab.example/'), sessionChildren);
            const deletion = await repo.deleteNodes([tab.logicalId]);
            await deletion.materialized;
            await coordinator.flushNow();
            check('empty session subfolder retained while session exists', (await chrome.bookmarks.getChildren(sessionFolder.id)).length === 0 && (await bookmarkExists(sessionFolder.id)) && Boolean(await store.read('shadowContainers', fresh.sessionId)));
            await store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.delete('shadowContainers', fresh.sessionId));
            await coordinator.flushNow();
            const reused = await store.read('shadowContainers', fresh.sessionId);
            check('unclaimed folder with expected title reused instead of duplicated', reused.bookmarkContainerId === sessionFolder.id
                && (await chrome.bookmarks.getChildren(root.id)).filter(child => child.title === 'Fresh Session').length === 1, reused);
        });
    });

    await scenario('9-restore-from-bookmarks-fresh-database-zero-writes-conflict-resolution', async () => {
        let rootId = null;
        let bookmarkTreeBefore = null;
        const oldLogicalIds = new Set();
        let deletedLogicalId = null;
        let deletedFolderTitle = null;
        let deletedTabTitle = 'B';
        const env1 = await createEnv('restore-old');
        try {
            const repo = env1.repo;
            const work = await createSession(repo, 'Work');
            await createTab(repo, work.sessionId, work.sessionId, 'https://a.example/', 'A');
            const group = await createGroup(repo, work.sessionId, work.sessionId, 'Dev', 'blue');
            await createTab(repo, work.sessionId, group.logicalId, 'https://g.example/', 'G');
            await createTab(repo, work.sessionId, work.sessionId, 'https://b.example/', 'B');
            const personal = await createSession(repo, 'Personal');
            await createTab(repo, personal.sessionId, personal.sessionId, 'https://p.example/', 'P');
            await env1.coordinator.init();
            await env1.coordinator.flushNow();
            const root = await findRoot();
            rootId = root.id;
            bookmarkTreeBefore = await chrome.bookmarks.getSubTree(root.id);
            for (const node of await env1.store.readAll('nodes')) oldLogicalIds.add(node.logicalId);
        } finally {
            await env1.dispose({ disposeCoordinator: true, deleteDatabase: true });
        }
        const env2 = await createEnv('restore-fresh');
        try {
            const { repo, store, coordinator, importer } = env2;
            const discovered = await importer.discoverRoot();
            check('discoverRoot finds existing root in fresh database', discovered.rootId === rootId);
            const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: rootId });
            check('initial import maps both session folders', imported.length === 2, imported);
            const sessions = await repo.listSessions();
            const nodes = await store.readAll('nodes');
            check('restored nodes get fresh logical IDs (not old)', nodes.length === 5 && nodes.every(node => !oldLogicalIds.has(node.logicalId)) && nodes.every(node => node.logicalId.startsWith('restore-fresh-imp-')));
            check('restored tab/group counts', nodes.filter(node => node.kind === 'tab').length === 4 && nodes.filter(node => node.kind === 'group').length === 1);
            const restoredWork = sessions.find(session => session.name === 'Work');
            const rootOrder = await orderedLogicalIds(repo, restoredWork.sessionId);
            check('restored root order has three items', rootOrder.length === 3, rootOrder);
            const restoredGroup = nodes.find(node => node.kind === 'group');
            check('restored group metadata parsed', restoredGroup.name === 'Dev' && restoredGroup.color === 'blue');
            check('restored group child order', JSON.stringify(await orderedLogicalIds(repo, restoredGroup.logicalId)) === JSON.stringify([nodes.find(node => node.kind === 'tab' && node.title === 'G').logicalId]));
            check('restored shadowLinks and shadowContainers populated', (await store.readAll('shadowLinks')).length === 5 && (await store.readAll('shadowContainers')).length === 3);
            check('initial import leaves outbox empty', (await store.readAll('exportOutbox')).length === 0);
            await coordinator.init();
            resetCounts();
            await coordinator.flushNow();
            check('initial flush after restore performs ZERO bookmark creates/moves/updates (only get checks allowed)', writeCalls() === 0, counts);
            check('restored mirror matches original bookmark tree exactly', JSON.stringify(await chrome.bookmarks.getSubTree(rootId)) === JSON.stringify(bookmarkTreeBefore));
            check('outbox remains empty after restore flush', (await store.readAll('exportOutbox')).length === 0);
            // Delete a bookmark externally and confirm real coordinator conflict resolution restores it.
            const links = await store.readAll('shadowLinks');
            const tabBLink = links.find(link => link.kind === 'tab' && link.baseTitle === deletedTabTitle);
            check('restored link for B exists', Boolean(tabBLink));
            await chrome.bookmarks.remove(tabBLink.bookmarkId);
            await waitForInbox(store, row => row.key === `node:${tabBLink.bookmarkId}` && row.latestEventType === 'removed', 'removed inbox row after restore');
            await env2.coordinator._inboxQueue;
            await coordinator.reconcileInboxNow();
            const conflict = (await store.readAll('shadowConflicts')).find(entry => entry.status === 'pending' && entry.type === 'delete' && entry.logicalId === tabBLink.logicalId);
            check('external delete creates pending delete conflict after restore', Boolean(conflict) && Boolean(await repo.getNode(tabBLink.logicalId)));
            check('deleted bookmark not recreated before confirmation', !(await bookmarkExists(tabBLink.bookmarkId)));
            const restoredBookmark = await coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
            check('restore-bookmark conflict resolution recreates bookmark', restoredBookmark.status === 'resolved');
            const created = (await chrome.bookmarks.get(restoredBookmark.bookmarkId))[0];
            check('recreated bookmark content correct', created.title === deletedTabTitle && created.url === 'https://b.example/', created);
            check('recreated bookmark mapped to logical node', (await store.readAll('shadowLinks')).find(link => link.logicalId === tabBLink.logicalId).bookmarkId === restoredBookmark.bookmarkId);
            await coordinator.flushNow();
            check('outbox empty after conflict restore', (await store.readAll('exportOutbox')).length === 0);
        } finally {
            await env2.dispose();
        }
    });

    await scenario('10-coordinator-restart-persistence-real-indexeddb', async () => {
        await withEnv('restart', async env => {
            const { repo, store, coordinator, clock } = env;
            const session = await createSession(repo, 'Restart');
            const externalTab = await createTab(repo, session.sessionId, session.sessionId, 'https://external-target.example/', 'External target');
            const localTab = await createTab(repo, session.sessionId, session.sessionId, 'https://local-target.example/', 'Local target');
            await coordinator.init();
            await coordinator.flushNow();
            const links = await store.readAll('shadowLinks');
            const externalLink = links.find(link => link.logicalId === externalTab.logicalId);
            const localLink = links.find(link => link.logicalId === localTab.logicalId);
            await chrome.bookmarks.update(externalLink.bookmarkId, { title: 'External before restart', url: 'https://external-before-restart.example/' });
            await waitForInbox(store, row => row.key === `node:${externalLink.bookmarkId}` && row.dirtyContent, 'persisted inbox row before restart');
            await env.coordinator._inboxQueue;
            const localEdit = await repo.updateTabMetadata(localTab.logicalId, { title: 'Local pending before restart', url: 'https://local-pending.example/' });
            await localEdit.materialized;
            check('inbox row persisted in real IndexedDB before dispose', Boolean(await store.read('bookmarkInbox', `node:${externalLink.bookmarkId}`)));
            check('outbox row persisted in real IndexedDB before dispose', Boolean(await store.read('exportOutbox', localTab.logicalId)));
            await coordinator.dispose();
            const restarted = new BookmarkShadowCoordinator({ gateway, domain: repo, shadowStore: store, timers: new FakeTimers(), clock });
            await restarted.init();
            await restarted.flushNow();
            const externalNode = await repo.getNode(externalTab.logicalId);
            check('persisted inbox row processed by restarted coordinator', externalNode.title === 'External before restart' && externalNode.url === 'https://external-before-restart.example/', externalNode);
            const localBookmark = (await chrome.bookmarks.get(localLink.bookmarkId))[0];
            check('persisted outbox row exported by restarted coordinator', localBookmark.title === 'Local pending before restart' && localBookmark.url === 'https://local-pending.example/', localBookmark);
            check('inbox and outbox empty after restarted flush', (await store.readAll('bookmarkInbox')).length === 0 && (await store.readAll('exportOutbox')).length === 0);
            check('no pending conflicts after restarted flush', (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0);
            await restarted.dispose();
        });
    });

    await scenario('11-review-minors-group-move-revision-nested-takeover-real-repository', async () => {
        await withEnv('minor-group', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'GroupMeta');
            const group = await createGroup(repo, session.sessionId, session.sessionId, 'Original', 'blue');
            await createTab(repo, session.sessionId, group.logicalId, 'https://child.example/', 'Child');
            await coordinator.init();
            await coordinator.flushNow();
            const sessionFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId).bookmarkContainerId;
            const oldGroupLink = (await store.readAll('shadowLinks')).find(link => link.logicalId === group.logicalId);
            await chrome.bookmarks.move(oldGroupLink.bookmarkId, { parentId: '1', index: 0 });
            await waitForInbox(store, row => row.key === `node:${oldGroupLink.bookmarkId}` && row.latestEventType === 'moved', 'group moved inbox row');
            const metaReceipt = await repo.updateGroupMeta(group.logicalId, { name: 'Renamed', color: 'red' });
            await metaReceipt.materialized;
            await coordinator.flushNow();
            const movedFolder = (await chrome.bookmarks.get(oldGroupLink.bookmarkId))[0];
            check('externally moved group folder not renamed as our own', movedFolder.parentId === '1' && movedFolder.title === 'Original [blue]', movedFolder);
            const newContainer = (await store.readAll('shadowContainers')).find(container => container.containerId === group.logicalId);
            const newFolder = (await chrome.bookmarks.get(newContainer.bookmarkContainerId))[0];
            check('group container recreated under proper session folder with renamed title', newContainer.bookmarkContainerId !== oldGroupLink.bookmarkId && newFolder.parentId === sessionFolder && newFolder.title === 'Renamed [red]', newFolder);
            check('group link baseParent uses expected folder id', (await store.readAll('shadowLinks')).find(link => link.logicalId === group.logicalId).baseParentBookmarkId === sessionFolder);
        });
        await withEnv('minor-move-rev', async env => {
            const { repo, store, coordinator } = env;
            const s1 = await createSession(repo, 'MoveSource');
            const s2 = await createSession(repo, 'MoveTarget');
            const tab = await createTab(repo, s1.sessionId, s1.sessionId, 'https://moved.example/', 'Moved');
            await coordinator.init();
            await coordinator.flushNow();
            const link = (await store.readAll('shadowLinks')).find(candidate => candidate.logicalId === tab.logicalId);
            const targetFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === s2.sessionId).bookmarkContainerId;
            const initialRevision = link.lastExportedRevision;
            await chrome.bookmarks.move(link.bookmarkId, { parentId: targetFolder, index: 0 });
            await waitForInbox(store, row => row.key === `node:${link.bookmarkId}` && row.latestEventType === 'moved', 'tab moved inbox row');
            await env.coordinator._inboxQueue;
            await coordinator.reconcileInboxNow();
            const movedNode = await repo.getNode(tab.logicalId);
            const movedLink = (await store.readAll('shadowLinks')).find(candidate => candidate.logicalId === tab.logicalId);
            check('external cross-container move updates logical container and increments revision', movedNode.containerId === s2.sessionId && movedNode.sessionId === s2.sessionId && movedNode.revision > initialRevision, movedNode);
            check('applyExternalMove refreshes lastExportedRevision to refreshed node revision', movedLink.baseParentBookmarkId === targetFolder && movedLink.lastExportedRevision === movedNode.revision, movedLink);
            check('external move creates no outbox rows', (await store.readAll('exportOutbox')).length === 0);
        });
        await withEnv('minor-takeover', async env => {
            const { repo, store, coordinator, importer } = env;
            const work = await createSession(repo, 'Target');
            await createTab(repo, work.sessionId, work.sessionId, 'https://target.example/', 'Target tab');
            const other = await createSession(repo, 'Source');
            const outer = await createGroup(repo, other.sessionId, other.sessionId, 'Outer', 'blue');
            const inner = await createGroup(repo, other.sessionId, outer.logicalId, 'Inner', 'red');
            await createTab(repo, other.sessionId, outer.logicalId, 'https://outer-tab.example/', 'Outer tab');
            await createTab(repo, other.sessionId, inner.logicalId, 'https://inner-tab.example/', 'Inner tab');
            await coordinator.init();
            await coordinator.flushNow();
            const otherFolder = (await store.readAll('shadowContainers')).find(container => container.containerId === other.sessionId).bookmarkContainerId;
            const containersBefore = structuredClone(await store.readAll('shadowContainers'));
            const linksBefore = structuredClone(await store.readAll('shadowLinks'));
            const oldIds = [other.sessionId, outer.logicalId, inner.logicalId];
            const originalImport = repo.importBookmarkPlan.bind(repo);
            let failOnce = true;
            repo.importBookmarkPlan = async plan => {
                if (failOnce) { failOnce = false; throw new Error('simulated real chromium takeover import failure'); }
                return originalImport(plan);
            };
            let rejection = null;
            try {
                await importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder, confirmed: true, allowTakeover: true });
            } catch (error) { rejection = error; }
            repo.importBookmarkPlan = originalImport;
            check('failed nested-group takeover rejects', /simulated real chromium takeover import failure/.test(String(rejection && rejection.message)), rejection && rejection.message);
            check('failed takeover leaves nested containers and links unchanged',
                JSON.stringify(await store.readAll('shadowContainers')) === JSON.stringify(containersBefore)
                && JSON.stringify(await store.readAll('shadowLinks')) === JSON.stringify(linksBefore));
            const restored = await importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder, confirmed: true, allowTakeover: true });
            const containersAfter = await store.readAll('shadowContainers');
            const linksAfter = await store.readAll('shadowLinks');
            check('successful takeover removes every old conflicting session container', oldIds.every(id => !containersAfter.some(container => container.containerId === id)), containersAfter);
            const newNodes = await store.getAllByIndex('nodes', 'bySessionId', work.sessionId);
            const newIds = new Set(newNodes.map(node => node.logicalId));
            check('takeover links all belong to newly imported nodes only', linksAfter.length === newNodes.length && linksAfter.every(link => newIds.has(link.logicalId)), { links: linksAfter.length, nodes: newNodes.length });
            check('takeover containers have no duplicate stale group folder mappings', new Set(containersAfter.map(container => container.bookmarkContainerId)).size === containersAfter.length
                && containersAfter.length === 1 + newNodes.filter(node => node.kind === 'group').length, containersAfter);
            check('nested group containers link their own folders', containersAfter.filter(container => container.containerId !== work.sessionId).every(container => linksAfter.some(link => link.logicalId === container.containerId && link.bookmarkId === container.bookmarkContainerId)));
            check('takeover leaves outbox empty', (await store.readAll('exportOutbox')).length === 0);
            check('restored session id returned', restored.sessionId === work.sessionId);
        });
    });

    await scenario('12-integration-minors-cache-vanished-mirror-force-new-and-attach-pending', async () => {
        await withEnv('minor-mirror-cache', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'VanishedReal');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://vanish.example/', 'Vanish');
            const group = await createGroup(repo, session.sessionId, session.sessionId, 'VGroup', 'blue');
            const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://vgroup.example/', 'VGroup tab');
            await coordinator.init();
            await coordinator.flushNow();
            const containers = await store.readAll('shadowContainers');
            const oldFolder = containers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
            resetCounts();
            await coordinator.flushNow();
            check('immediate unchanged flush uses folder verification cache (zero bookmark get calls)', (counts.get || 0) === 0, counts);
            await coordinator.dispose();
            await chrome.bookmarks.removeTree(oldFolder);
            const restarted = new BookmarkShadowCoordinator({ gateway, domain: repo, shadowStore: store, timers: new FakeTimers(), clock: env.clock });
            await restarted.init();
            await restarted.flushNow();
            const root = await findRoot();
            const newFolder = (await chrome.bookmarks.getChildren(root.id)).find(folder => folder.title === 'VanishedReal');
            check('vanished ok session folder recreated as single replacement', Boolean(newFolder) && newFolder.id !== oldFolder, newFolder);
            const newLinks = await store.readAll('shadowLinks');
            const newContainers = await store.readAll('shadowContainers');
            const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
            let allLinksExist = newLinks.length === 3;
            for (const link of newLinks) {
                if (!(await bookmarkExists(link.bookmarkId))) allLinksExist = false;
            }
            check('vanished mirror recreated all group/tab links pointing to existing bookmarks', allLinksExist, newLinks);
            const groupFolder = (await chrome.bookmarks.get(newGroupContainer.bookmarkContainerId))[0];
            const tabLink = newLinks.find(link => link.logicalId === tab.logicalId);
            const groupTabLink = newLinks.find(link => link.logicalId === groupTab.logicalId);
            check('re-mirrored group/tabs placed inside recreated session folder',
                (await chrome.bookmarks.get(tabLink.bookmarkId))[0].parentId === newFolder.id
                && groupFolder.parentId === newFolder.id
                && (await chrome.bookmarks.get(groupTabLink.bookmarkId))[0].parentId === groupFolder.id, { newFolder, groupFolder });
            await restarted.dispose();
        });
        await withEnv('minor-force-new', async env => {
            const { repo, store, coordinator, importer } = env;
            const original = await createSession(repo, 'ForceReal');
            const tab = await createTab(repo, original.sessionId, original.sessionId, 'https://force.example/', 'Force');
            await coordinator.init();
            await coordinator.flushNow();
            const root = await findRoot();
            const folder = (await store.readAll('shadowContainers')).find(container => container.containerId === original.sessionId).bookmarkContainerId;
            const bookmarkId = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId).bookmarkId;
            const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'Old edit', url: 'https://old-force.example/' });
            await edit.materialized;
            let rejection = null;
            try {
                await importer.importInitialFromBookmarks({ rootBookmarkId: root.id, sessionFolderIds: [folder], forceNewSession: true });
            } catch (error) {
                rejection = error;
            }
            check('forceNewSession on bound folder requires allowTakeover', rejection && rejection.code === 'BOOKMARK_FOLDER_ALREADY_BOUND', rejection && rejection.code);
            const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id, sessionFolderIds: [folder], forceNewSession: true, allowTakeover: true });
            const newLink = (await store.readAll('shadowLinks')).find(link => link.bookmarkId === bookmarkId);
            check('allowTakeover forceNewSession remaps bookmark to fresh logical node', imported.length === 1 && Boolean(newLink) && newLink.logicalId !== tab.logicalId, newLink);
            check('allowTakeover forceNewSession clears superseded old outbox row', (await store.read('exportOutbox', tab.logicalId)) === undefined);
            await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
                tx.put('exportOutbox', {
                    logicalId: tab.logicalId, seq: 9000, operation: 'upsert', nodeKind: 'tab', bookmarkId,
                    dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
                    tombstone: null, revision: 3
                });
            });
            await coordinator.flushNow();
            await coordinator.flushNow();
            const bookmark = (await chrome.bookmarks.get(bookmarkId))[0];
            check('stale reused-bookmark outbox upsert never modifies taken-over bookmark', bookmark.title === 'Force' && bookmark.url === 'https://force.example/', bookmark);
        });
        await withEnv('minor-attach', async env => {
            const { repo, store } = env;
            const session = await createSession(repo, 'AttachReal');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://attach.example/', 'Attach');
            const attach = await repo.attachLive({ id: 910, windowId: 1, groupId: -1, url: 'https://attach.example/', title: 'Attach', index: 0 }, tab.logicalId);
            await attach.materialized;
            const checkpoint = await repo.commitLiveMetadataCheckpoint([{ nativeTabId: 910, logicalId: tab.logicalId }], { url: 'https://checkpoint.example/', title: 'Checkpoint' });
            await checkpoint.materialized;
            const refresh = await repo.attachLive({ id: 910, windowId: 2, groupId: -1, url: 'https://checkpoint.example/', title: 'Checkpoint', index: 0 }, tab.logicalId);
            await refresh.materialized;
            const row = await store.read('liveLinks', 910);
            check('attachLive refresh preserves pending unmount marker and updates window', row.unmountPending === true && row.windowId === 2, row);
        });
    });

    await scenario('13-moved-session-folder-repair-real-repository', async () => {
        for (const reconcileBeforeFlush of [false, true]) {
            // Each iteration uses a fresh IndexedDB but the same Chromium profile, so clear the previous iteration's
            // bookmarks first; otherwise the fresh database could reuse an unclaimed folder with the same title.
            await cleanupAllBookmarks();
            await withEnv(`move-root-${reconcileBeforeFlush}`, async env => {
                const { repo, store, coordinator } = env;
                const session = await createSession(repo, 'MoveRoot');
                const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://move-root-original.example/', 'MoveRoot tab');
                await coordinator.init();
                await coordinator.flushNow();
                const root = await findRoot();
                const oldContainer = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId);
                const oldFolderId = oldContainer.bookmarkContainerId;
                const oldLink = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId);
                const oldBookmarkId = oldLink.bookmarkId;
                check('baseline session folder under InfiniTabs root', (await chrome.bookmarks.get(oldFolderId))[0].parentId === root.id);
                // Real Chromium bookmarks path: move the session subfolder externally under an unrelated bar folder.
                const otherFolder = await gateway.create({ parentId: '1', title: 'Other destination' });
                await chrome.bookmarks.move(oldFolderId, { parentId: otherFolder.id, index: 0 });
                await waitForInbox(store, row => row.key === `node:${oldFolderId}` && row.latestEventType === 'moved', 'moved session folder inbox row');
                await coordinator._inboxQueue;
                if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
                const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'MoveRoot edited', url: 'https://move-root-edited.example/' });
                await edit.materialized;
                await coordinator.flushNow();
                const movedFolder = (await chrome.bookmarks.get(oldFolderId))[0];
                check(`moved session folder stays at external parent (reconcile=${reconcileBeforeFlush})`, movedFolder.parentId === otherFolder.id && movedFolder.title === 'MoveRoot', movedFolder);
                const movedChildren = await chrome.bookmarks.getChildren(oldFolderId);
                const oldBookmark = (await chrome.bookmarks.get(oldBookmarkId))[0];
                check(`no writes into externally moved folder (reconcile=${reconcileBeforeFlush})`,
                    movedChildren.length === 1 && movedChildren[0].id === oldBookmarkId
                    && oldBookmark.title === 'MoveRoot tab' && oldBookmark.url === 'https://move-root-original.example/', oldBookmark);
                const newContainer = (await store.readAll('shadowContainers')).find(container => container.containerId === session.sessionId);
                check(`session container remapped to fresh folder (reconcile=${reconcileBeforeFlush})`,
                    Boolean(newContainer) && newContainer.status === 'ok' && newContainer.bookmarkContainerId !== oldFolderId, newContainer);
                const newFolder = (await chrome.bookmarks.get(newContainer.bookmarkContainerId))[0];
                check(`recreated session folder direct child of InfiniTabs root (reconcile=${reconcileBeforeFlush})`, newFolder.parentId === root.id, newFolder);
                const newLink = (await store.readAll('shadowLinks')).find(link => link.logicalId === tab.logicalId);
                const newBookmark = newLink ? (await chrome.bookmarks.get(newLink.bookmarkId))[0] : null;
                check(`dirty tab remapped inside recreated session folder (reconcile=${reconcileBeforeFlush})`,
                    Boolean(newLink) && newLink.bookmarkId !== oldBookmarkId && newLink.baseParentBookmarkId === newFolder.id
                    && Boolean(newBookmark) && newBookmark.parentId === newFolder.id && newBookmark.title === 'MoveRoot edited'
                    && newBookmark.url === 'https://move-root-edited.example/', newBookmark);
                check(`no stale moved-folder link or outbox rows (reconcile=${reconcileBeforeFlush})`,
                    (await store.read('shadowLinks', oldBookmarkId)) === undefined
                    && (await store.readAll('exportOutbox')).length === 0
                    && (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0);
            });
        }
    });

    await scenario('14-external-root-move-and-delete-repair-real-chromium', async () => {
        // Part A: externally moved root folder under another bar folder + dirty tab update.
        await withEnv('root-moved', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'MovedRoot');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://moved-root-original.example/', 'MovedRoot tab');
            const group = await createGroup(repo, session.sessionId, session.sessionId, 'Nested', 'blue');
            const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://nested-original.example/', 'Nested tab');
            await coordinator.init();
            const cleanStatus = await coordinator.flushNow();
            check('moved-root baseline flush clean', cleanStatus.lastError === null && cleanStatus.pendingOutboxCount === 0, cleanStatus);
            const oldRoot = await findRoot();
            check('moved-root baseline root under bookmarks bar', Boolean(oldRoot) && (await chrome.bookmarks.get(oldRoot.id))[0].parentId === '1', oldRoot);
            const oldContainers = await store.readAll('shadowContainers');
            const oldSessionFolderId = oldContainers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
            const oldGroupFolderId = oldContainers.find(container => container.containerId === group.logicalId).bookmarkContainerId;
            const oldLinks = await store.readAll('shadowLinks');
            const oldSubtreeIds = await collectBookmarkSubtreeIds(oldRoot.id);
            // Real Chromium external move under an unrelated bookmarks-bar folder.
            const other = await chrome.bookmarks.create({ parentId: '1', title: 'Other destination' });
            await chrome.bookmarks.move(oldRoot.id, { parentId: other.id, index: 0 });
            await waitForInbox(store, row => row.key === `node:${oldRoot.id}` && row.latestEventType === 'moved', 'moved root inbox row');
            await coordinator._inboxQueue;
            check('moved-root externally relocated before flush', (await chrome.bookmarks.get(oldRoot.id))[0].parentId === other.id);
            const oldTreeBefore = JSON.stringify(await chrome.bookmarks.getSubTree(oldRoot.id));
            const spy = spyGatewayWrites();
            try {
                const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'MovedRoot edited', url: 'https://moved-root-edited.example/' });
                await edit.materialized;
                const status = await coordinator.flushNow();
                check('moved-root one dirty flushNow converges cleanly', status.lastError === null && status.pendingOutboxCount === 0, status);
            } finally {
                spy.restore();
            }
            const newRoot = await findRoot();
            check('moved-root fresh root folder created directly under bookmarks bar',
                Boolean(newRoot) && newRoot.id !== oldRoot.id && (await chrome.bookmarks.get(newRoot.id))[0].parentId === '1', newRoot);
            const oldRootAfter = (await chrome.bookmarks.get(oldRoot.id))[0];
            check('moved-root old root stays at external parent with untouched subtree',
                oldRootAfter.parentId === other.id && oldRootAfter.title === 'InfiniTabs Sessions'
                && JSON.stringify(await chrome.bookmarks.getSubTree(oldRoot.id)) === oldTreeBefore, oldRootAfter);
            check('moved-root zero bookmark writes target old moved subtree or other folder',
                !spy.calls.some(call => call.targetId && oldSubtreeIds.has(call.targetId))
                && !spy.calls.some(call => call.parentId && (oldSubtreeIds.has(call.parentId) || call.parentId === other.id)), spy.calls);
            const newContainers = await store.readAll('shadowContainers');
            const newSessionContainer = newContainers.find(container => container.containerId === session.sessionId);
            const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
            check('moved-root session and group containers remapped to fresh folders',
                Boolean(newSessionContainer) && newSessionContainer.status === 'ok' && newSessionContainer.bookmarkContainerId !== oldSessionFolderId
                && Boolean(newGroupContainer) && newGroupContainer.status === 'ok' && newGroupContainer.bookmarkContainerId !== oldGroupFolderId,
                { newSessionContainer, newGroupContainer });
            const newSessionFolder = (await chrome.bookmarks.get(newSessionContainer.bookmarkContainerId))[0];
            const newGroupFolder = (await chrome.bookmarks.get(newGroupContainer.bookmarkContainerId))[0];
            check('moved-root fresh session folder direct child of fresh root and group inside it',
                newSessionFolder.parentId === newRoot.id && newSessionFolder.title === 'MovedRoot'
                && newGroupFolder.parentId === newSessionFolder.id && newGroupFolder.title === 'Nested [blue]',
                { newSessionFolder, newGroupFolder });
            const newLinks = await store.readAll('shadowLinks');
            const newSubtreeIds = await collectBookmarkSubtreeIds(newRoot.id);
            let allLinksUnderNewRoot = newLinks.length === 3;
            for (const link of newLinks) {
                if (oldSubtreeIds.has(link.bookmarkId) || !newSubtreeIds.has(link.bookmarkId)) allLinksUnderNewRoot = false;
                const liveBookmark = (await chrome.bookmarks.get(link.bookmarkId))[0];
                if (liveBookmark.parentId !== link.baseParentBookmarkId) allLinksUnderNewRoot = false;
            }
            check('moved-root all shadowLinks remapped under new root with zero old-subtree references', allLinksUnderNewRoot, newLinks);
            const newTabLink = newLinks.find(link => link.logicalId === tab.logicalId);
            const newGroupTabLink = newLinks.find(link => link.logicalId === groupTab.logicalId);
            const newTabBookmark = (await chrome.bookmarks.get(newTabLink.bookmarkId))[0];
            const newGroupTabBookmark = (await chrome.bookmarks.get(newGroupTabLink.bookmarkId))[0];
            check('moved-root dirty tab and group tab exported into fresh tree',
                newTabBookmark.parentId === newSessionFolder.id && newTabBookmark.title === 'MovedRoot edited'
                && newTabBookmark.url === 'https://moved-root-edited.example/'
                && newGroupTabBookmark.parentId === newGroupFolder.id && newGroupTabBookmark.title === 'Nested tab',
                { newTabBookmark, newGroupTabBookmark });
            check('moved-root outbox and pending conflicts clean after flush',
                (await store.readAll('exportOutbox')).length === 0
                && (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0
                && (await chrome.bookmarks.getChildren(newRoot.id)).length === 1);
        });
        // Part B: externally deleted root tree with every queued inbox row cleared (missed deletion event).
        await cleanupAllBookmarks();
        await withEnv('root-deleted', async env => {
            const { repo, store, coordinator } = env;
            const session = await createSession(repo, 'DeletedRoot');
            const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://deleted-root-original.example/', 'DeletedRoot tab');
            const group = await createGroup(repo, session.sessionId, session.sessionId, 'Bucket', 'green');
            const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://bucket-original.example/', 'Bucket tab');
            await coordinator.init();
            const cleanStatus = await coordinator.flushNow();
            check('deleted-root baseline flush clean', cleanStatus.lastError === null && cleanStatus.pendingOutboxCount === 0, cleanStatus);
            const oldRoot = await findRoot();
            check('deleted-root baseline root under bookmarks bar', Boolean(oldRoot) && (await chrome.bookmarks.get(oldRoot.id))[0].parentId === '1', oldRoot);
            const oldContainers = await store.readAll('shadowContainers');
            const oldSessionFolderId = oldContainers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
            const oldGroupFolderId = oldContainers.find(container => container.containerId === group.logicalId).bookmarkContainerId;
            const oldSubtreeIds = await collectBookmarkSubtreeIds(oldRoot.id);
            await chrome.bookmarks.removeTree(oldRoot.id);
            check('deleted-root old root tree externally gone', !(await bookmarkExists(oldRoot.id)));
            // Drain Chrome bookmark event persistence, then clear every inbox row so reconcile never sees the deletion.
            for (let attempt = 0; attempt < 6; attempt++) {
                await sleep(70);
                await coordinator._inboxQueue;
                const rows = await store.readAll('bookmarkInbox');
                if (rows.length === 0 && attempt > 0) break;
                if (rows.length > 0) {
                    await store.runTransaction(['bookmarkInbox'], 'readwrite', tx => {
                        for (const row of rows) tx.delete('bookmarkInbox', row.key);
                    });
                }
            }
            await sleep(100);
            await coordinator._inboxQueue;
            const lateRows = await store.readAll('bookmarkInbox');
            if (lateRows.length > 0) {
                await store.runTransaction(['bookmarkInbox'], 'readwrite', tx => {
                    for (const row of lateRows) tx.delete('bookmarkInbox', row.key);
                });
            }
            check('deleted-root bookmarkInbox cleared before dirty flush', (await store.readAll('bookmarkInbox')).length === 0);
            const spy = spyGatewayWrites();
            try {
                const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'DeletedRoot edited', url: 'https://deleted-root-edited.example/' });
                await edit.materialized;
                const status = await coordinator.flushNow();
                check('deleted-root one dirty flushNow converges cleanly', status.lastError === null && status.pendingOutboxCount === 0, status);
            } finally {
                spy.restore();
            }
            const newRoot = await findRoot();
            check('deleted-root fresh root folder created directly under bookmarks bar',
                Boolean(newRoot) && newRoot.id !== oldRoot.id && (await chrome.bookmarks.get(newRoot.id))[0].parentId === '1', newRoot);
            check('deleted-root zero bookmark writes target old deleted subtree',
                !spy.calls.some(call => call.targetId && oldSubtreeIds.has(call.targetId))
                && !spy.calls.some(call => call.parentId && oldSubtreeIds.has(call.parentId)), spy.calls);
            const newContainers = await store.readAll('shadowContainers');
            const newSessionContainer = newContainers.find(container => container.containerId === session.sessionId);
            const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
            check('deleted-root session and group containers remapped to fresh folders',
                Boolean(newSessionContainer) && newSessionContainer.status === 'ok' && newSessionContainer.bookmarkContainerId !== oldSessionFolderId
                && Boolean(newGroupContainer) && newGroupContainer.status === 'ok' && newGroupContainer.bookmarkContainerId !== oldGroupFolderId,
                { newSessionContainer, newGroupContainer });
            const newSessionFolder = (await chrome.bookmarks.get(newSessionContainer.bookmarkContainerId))[0];
            const newGroupFolder = (await chrome.bookmarks.get(newGroupContainer.bookmarkContainerId))[0];
            check('deleted-root fresh session folder direct child of fresh root and group inside it',
                newSessionFolder.parentId === newRoot.id && newSessionFolder.title === 'DeletedRoot'
                && newGroupFolder.parentId === newSessionFolder.id && newGroupFolder.title === 'Bucket [green]',
                { newSessionFolder, newGroupFolder });
            const newLinks = await store.readAll('shadowLinks');
            const newSubtreeIds = await collectBookmarkSubtreeIds(newRoot.id);
            let allLinksUnderNewRoot = newLinks.length === 3;
            for (const link of newLinks) {
                if (oldSubtreeIds.has(link.bookmarkId) || !newSubtreeIds.has(link.bookmarkId)) allLinksUnderNewRoot = false;
                const liveBookmark = (await chrome.bookmarks.get(link.bookmarkId))[0];
                if (liveBookmark.parentId !== link.baseParentBookmarkId) allLinksUnderNewRoot = false;
            }
            check('deleted-root all shadowLinks remapped under new root with zero old deleted references', allLinksUnderNewRoot, newLinks);
            const newTabLink = newLinks.find(link => link.logicalId === tab.logicalId);
            const newGroupTabLink = newLinks.find(link => link.logicalId === groupTab.logicalId);
            const newTabBookmark = (await chrome.bookmarks.get(newTabLink.bookmarkId))[0];
            const newGroupTabBookmark = (await chrome.bookmarks.get(newGroupTabLink.bookmarkId))[0];
            check('deleted-root dirty tab and group tab exported into fresh tree',
                newTabBookmark.parentId === newSessionFolder.id && newTabBookmark.title === 'DeletedRoot edited'
                && newTabBookmark.url === 'https://deleted-root-edited.example/'
                && newGroupTabBookmark.parentId === newGroupFolder.id && newGroupTabBookmark.title === 'Bucket tab',
                { newTabBookmark, newGroupTabBookmark });
            check('deleted-root outbox and pending conflicts clean after flush',
                (await store.readAll('exportOutbox')).length === 0
                && (await store.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length === 0
                && (await chrome.bookmarks.getChildren(newRoot.id)).length === 1);
        });
    });

    evidence.createdAt = new Date().toISOString();
    return { passed: checks.length, total: checks.length, checks, scenarios, evidence };
}
"""


def find_chromium_executable(explicit=None):
    """Resolve an explicit Chromium path, then prefer the documented installed chromium-1243 revision."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    roots = [Path(local_app_data) / "ms-playwright"] if local_app_data else []
    preferred = Path(local_app_data) / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe" if local_app_data else None
    if preferred and preferred.exists():
        return str(preferred)
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Temporary directory for the disposable extension copy and profile")
    parser.add_argument("--executable", type=Path, default=None, help="Explicit full Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Show the isolated browser window instead of running headless")
    args = parser.parse_args()
    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    if args.artifacts_dir is not None:
        artifacts_root = args.artifacts_dir
        artifacts_root.mkdir(parents=True, exist_ok=True)
        artifacts = Path(tempfile.mkdtemp(prefix="repository-shadow-integration-", dir=artifacts_root))
    else:
        artifacts = Path(tempfile.mkdtemp(prefix="repository-shadow-integration-", dir=base_temp))
    repo_root = Path(__file__).resolve().parents[1]
    source_extension = repo_root / "src"
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    shutil.copytree(source_extension, extension)
    (extension / "repository-shadow-test.html").write_text(TEST_PAGE, encoding="utf-8")
    (extension / "repository-shadow-test.js").write_text(TEST_MODULE, encoding="utf-8")
    executable = find_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1100, "height": 800},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(60000)
                verification = RepositoryShadowVerification(context, artifacts, extension, profile, executable)
                verification.run()
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL repository-shadow real Chromium verification: {error}", file=sys.stderr, flush=True)
        raise
    # Evidence JSON and extension copy stay for inspection; the disposable Chromium profile is removed after a clean run.
    shutil.rmtree(profile, ignore_errors=True)
    print(f"PASS repository-shadow real Chromium verification; evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    main()

// Real integration tests for LogicalRepository + MutationPipeline + BookmarkShadowCoordinator + BookmarkImporter.
// Unlike bookmark-coordinator.test.mjs (which uses a deterministic ShadowDomainPort test double), every scenario here
// wires the real repository/pipeline over MemoryLogicalDriver and drives BookmarkGateway over ChromeBookmarkSimulator.

import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';
import { BookmarkShadowCoordinator } from '../../src/core/bookmark-shadow.js';
import { BookmarkImporter } from '../../src/core/bookmark-importer.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';

/** Deterministic injected timers: zero-delay yields run as microtasks so coordinator batch yields never hang. */
class FakeTimers {
    constructor() {
        this.nextId = 1;
        this.timers = new Map();
    }

    setTimeout(fn, delay = 0) {
        if (delay <= 0) {
            queueMicrotask(fn);
            return -1;
        }
        const id = this.nextId++;
        this.timers.set(id, { fn, delay });
        return id;
    }

    clearTimeout(id) {
        if (id !== -1) this.timers.delete(id);
    }
}

/** Counts every BookmarkGateway operation through a Proxy around ChromeBookmarkSimulator. */
function createCountingChrome(simulator) {
    const counts = {};
    const countedMethods = new Set(['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree']);
    const bookmarks = new Proxy(simulator, {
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
    const totalCalls = () => Object.values(counts).reduce((sum, value) => sum + value, 0);
    const writeCalls = () => ['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counts[key] || 0), 0);
    return { chrome: { bookmarks }, counts, resetCounts, totalCalls, writeCalls };
}

function createUuidFactory(prefix = 'id') {
    let counter = 0;
    return () => `${prefix}-${String(++counter).padStart(6, '0')}`;
}

function createClock(start = 1000) {
    let now = start;
    return () => ++now;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, label = 'condition', timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await predicate();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await sleep(5);
    }
}

async function createHarness({
    driver = new MemoryLogicalDriver(),
    simulator = new ChromeBookmarkSimulator({ now: () => 500 }),
    settings = {},
    clock = createClock(),
    uuidPrefix = 'id',
    repo = null,
    coordinator = null
} = {}) {
    let pipeline = null;
    if (!repo) {
        pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
        repo = new LogicalRepository({
            store: driver,
            pipeline,
            cacheSize: 64,
            createUuid: createUuidFactory(uuidPrefix),
            clock
        });
        await repo.init();
    }
    const counted = createCountingChrome(simulator);
    const gateway = new BookmarkGateway({ chrome: counted.chrome });
    const timers = new FakeTimers();
    const shadowCoordinator = coordinator ?? new BookmarkShadowCoordinator({
        gateway,
        domain: repo,
        shadowStore: driver,
        settings,
        timers,
        clock
    });
    const importer = new BookmarkImporter({
        gateway,
        domain: repo,
        shadowStore: driver,
        now: clock,
        createUuid: createUuidFactory(`${uuidPrefix}-import`)
    });
    return { driver, simulator, counted, gateway, repo, pipeline, timers, coordinator: shadowCoordinator, importer, clock };
}

const materialize = async receipt => {
    await receipt.materialized;
    return receipt.value;
};

async function createSession(repo, name) {
    const receipt = await repo.createSession({ name });
    await receipt.materialized;
    return receipt.value;
}

async function createTab(repo, sessionId, containerId, url, title, extra = {}) {
    const receipt = await repo.createTab({ sessionId, containerId, url, title, ...extra });
    await receipt.materialized;
    return receipt.value;
}

async function createGroup(repo, sessionId, containerId, name, color, extra = {}) {
    const receipt = await repo.createGroup({ sessionId, containerId, name, color, ...extra });
    await receipt.materialized;
    return receipt.value;
}

async function orderedLogicalIds(repo, containerId) {
    const nodes = await repo.store.readAll('nodes');
    return nodes.filter(node => node.containerId === containerId)
        .sort((left, right) => left.label - right.label)
        .map(node => node.logicalId);
}

async function findRoot(gateway) {
    const children = await gateway.getChildren('1');
    return children.find(child => child.url == null && child.title === 'InfiniTabs Sessions') ?? null;
}

async function findFolderByTitle(gateway, parentId, title) {
    const children = await gateway.getChildren(parentId);
    return children.find(child => child.url == null && child.title === title) ?? null;
}

/** Wraps every BookmarkGateway write method to record target ids and destination parents for no-write-zone assertions. */
function spyOnGatewayWrites(gateway) {
    const calls = [];
    for (const method of ['create', 'update', 'move', 'remove']) {
        const original = gateway[method].bind(gateway);
        gateway[method] = async (...args) => {
            const first = args[0];
            const targetId = typeof first === 'string' ? first : (first?.id ?? null);
            const details = typeof first === 'string' ? (args[1] ?? null) : first;
            calls.push({ method, targetId, parentId: details?.parentId ?? null });
            return original(...args);
        };
    }
    return calls;
}

/** Collects every bookmark ID in the subtree rooted at rootId (root included) through the real gateway. */
async function collectSubtreeIds(gateway, rootId) {
    const root = await gateway.getSubTree(rootId);
    const ids = new Set();
    const visit = node => {
        ids.add(node.id);
        for (const child of node.children ?? []) visit(child);
    };
    visit(root);
    return ids;
}

async function shadowLinks(driver) {
    return driver.readAll('shadowLinks');
}

async function shadowContainers(driver) {
    return driver.readAll('shadowContainers');
}

async function outboxRows(driver) {
    return driver.readAll('exportOutbox');
}

async function waitForInbox(driver, predicate, label) {
    return waitFor(async () => {
        const rows = await driver.readAll('bookmarkInbox');
        return rows.some(predicate) ? rows : null;
    }, label);
}

test('integration 1: initial mirror of real repository sessions and groups matches logical IDs, parents and order; UUIDs survive reload', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, counted, coordinator } = harness;
    const work = await createSession(repo, 'Work');
    const personal = await createSession(repo, 'Personal');
    const tabA = await createTab(repo, work.sessionId, work.sessionId, 'https://work-a.example/', 'Work A');
    const group = await createGroup(repo, work.sessionId, work.sessionId, 'Dev', 'blue');
    const tabG = await createTab(repo, work.sessionId, group.logicalId, 'https://dev-inner.example/', 'Dev Inner');
    const tabP = await createTab(repo, personal.sessionId, personal.sessionId, 'https://personal.example/', 'Personal Tab');
    await coordinator.init();
    const status = await coordinator.flushNow();
    assert.equal(status.lastError, null);
    assert.equal(status.pendingOutboxCount, 0);
    const root = await findRoot(gateway);
    assert.ok(root);
    const sessionFolders = await gateway.getChildren(root.id);
    assert.deepEqual(sessionFolders.map(folder => folder.title), ['Work', 'Personal']);
    const workFolder = sessionFolders.find(folder => folder.title === 'Work');
    const personalFolder = sessionFolders.find(folder => folder.title === 'Personal');
    const workChildren = await gateway.getChildren(workFolder.id);
    assert.equal(workChildren.length, 2);
    assert.equal(workChildren[0].id, (await shadowLinks(driver)).find(link => link.logicalId === tabA.logicalId).bookmarkId);
    assert.equal(workChildren[0].url, 'https://work-a.example/');
    assert.equal(workChildren[1].url, undefined);
    assert.equal(workChildren[1].title, 'Dev [blue]');
    assert.equal(workChildren[1].id, (await shadowLinks(driver)).find(link => link.logicalId === group.logicalId).bookmarkId);
    const groupChildren = await gateway.getChildren(workChildren[1].id);
    assert.equal(groupChildren.length, 1);
    assert.equal(groupChildren[0].id, (await shadowLinks(driver)).find(link => link.logicalId === tabG.logicalId).bookmarkId);
    assert.equal(groupChildren[0].url, 'https://dev-inner.example/');
    const personalChildren = await gateway.getChildren(personalFolder.id);
    assert.equal(personalChildren.length, 1);
    assert.equal(personalChildren[0].title, 'Personal Tab');
    assert.equal(personalChildren[0].id, (await shadowLinks(driver)).find(link => link.logicalId === tabP.logicalId).bookmarkId);
    const containers = await shadowContainers(driver);
    assert.equal((await containers.find(container => container.containerId === work.sessionId)).bookmarkContainerId, workFolder.id);
    assert.equal((await containers.find(container => container.containerId === group.logicalId)).bookmarkContainerId, workChildren[1].id);
    assert.equal((await containers.find(container => container.containerId === personal.sessionId)).bookmarkContainerId, personalFolder.id);
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    const logicalIdsBefore = (await driver.readAll('nodes')).map(node => node.logicalId).sort();
    assert.ok(logicalIdsBefore.every(id => /^id-\d{6}$/.test(id)), 'repository UUIDs are string logical IDs');
    // Reload into a fresh repository/pipeline over the same committed store: identical logical IDs and zero extra writes.
    await coordinator.dispose();
    await harness.pipeline.close();
    const freshPipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    const freshRepo = new LogicalRepository({
        store: driver,
        pipeline: freshPipeline,
        cacheSize: 64,
        createUuid: createUuidFactory('reload'),
        clock: createClock(5000)
    });
    await freshRepo.init();
    const freshCoordinator = new BookmarkShadowCoordinator({
        gateway,
        domain: freshRepo,
        shadowStore: driver,
        timers: new FakeTimers(),
        clock: createClock(6000)
    });
    await freshCoordinator.init();
    counted.resetCounts();
    await freshCoordinator.flushNow();
    assert.equal(counted.writeCalls(), 0, 'reloaded flush performs zero bookmark writes');
    assert.deepEqual((await driver.readAll('nodes')).map(node => node.logicalId).sort(), logicalIdsBefore);
    assert.equal((await gateway.getChildren(root.id)).map(folder => folder.id).join('|'), sessionFolders.map(folder => folder.id).join('|'));
    await freshCoordinator.dispose();
    await freshPipeline.close();
    void simulator;
});

test('integration 2: live navigation metadata update and unmount-style update keep bookmark identity', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, coordinator } = harness;
    const session = await createSession(repo, 'Navigation');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://initial.example/', 'Initial');
    const attach = await repo.attachLive({
        nativeTabId: 101,
        windowId: 1,
        groupId: -1,
        url: 'https://initial.example/',
        title: 'Initial',
        index: 0
    }, tab.logicalId);
    await attach.materialized;
    await coordinator.init();
    await coordinator.flushNow();
    const linkBefore = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    assert.ok(linkBefore);
    const bookmarkId = linkBefore.bookmarkId;
    const nav = await repo.updateTabMetadata(tab.logicalId, { url: 'https://navigated.example/', title: 'Navigated' });
    await nav.materialized;
    await coordinator.flushNow();
    const afterNav = await gateway.get(bookmarkId);
    assert.equal(afterNav.id, bookmarkId, 'navigation update keeps bookmark ID');
    assert.equal(afterNav.url, 'https://navigated.example/');
    assert.equal(afterNav.title, 'Navigated');
    const linkAfterNav = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    assert.equal(linkAfterNav.baseUrl, 'https://navigated.example/');
    assert.equal(linkAfterNav.baseTitle, 'Navigated');
    // Unmount the live attachment, then apply a metadata update as if persistence finalized after unmount.
    const detach = await repo.detachLive(101);
    await detach.materialized;
    const unmountEdit = await repo.updateTabMetadata(tab.logicalId, { url: 'https://after-unmount.example/', title: 'After unmount' });
    await unmountEdit.materialized;
    await coordinator.flushNow();
    const afterUnmount = await gateway.get(bookmarkId);
    assert.equal(afterUnmount.id, bookmarkId, 'unmount-style metadata update keeps bookmark identity');
    assert.equal(afterUnmount.url, 'https://after-unmount.example/');
    assert.equal(afterUnmount.title, 'After unmount');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId).bookmarkId, bookmarkId);
});

test('integration 3: concurrent real repository mutations during delayed bookmark writes survive ack and converge on second flush', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'Concurrent');
    const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
    const tabB = await createTab(repo, session.sessionId, session.sessionId, 'https://b.example/', 'B');
    await coordinator.init();
    await coordinator.flushNow();
    const linkA = (await shadowLinks(driver)).find(link => link.logicalId === tabA.logicalId);
    const linkB = (await shadowLinks(driver)).find(link => link.logicalId === tabB.logicalId);
    assert.ok(linkA && linkB);
    const firstEdit = await repo.updateTabMetadata(tabA.logicalId, { title: 'Edit 1', url: 'https://edit1.example/' });
    await firstEdit.materialized;
    const firstOutbox = (await outboxRows(driver)).find(row => row.logicalId === tabA.logicalId);
    assert.ok(firstOutbox);
    const updateGate = deferred();
    const updateStarted = deferred();
    const originalUpdate = gateway.update.bind(gateway);
    let intercepted = false;
    gateway.update = async (id, changes) => {
        if (id === linkA.bookmarkId && !intercepted) {
            intercepted = true;
            updateStarted.resolve();
            await updateGate.promise;
        }
        return originalUpdate(id, changes);
    };
    // Wrap domain.runExclusive to pause the completion acknowledgement exclusive unit while we enqueue another mutation.
    const ackGate = deferred();
    const ackEntered = deferred();
    const originalRunExclusive = repo.runExclusive.bind(repo);
    let wrappedFirstExclusive = true;
    repo.runExclusive = async fn => {
        if (!wrappedFirstExclusive) return originalRunExclusive(fn);
        wrappedFirstExclusive = false;
        return originalRunExclusive(async () => {
            ackEntered.resolve();
            await ackGate.promise;
            return fn();
        });
    };
    const flushPromise = coordinator.flushNow();
    await updateStarted.promise;
    // While gateway.update is paused, enqueue newer real domain mutations (higher outbox seqs).
    const secondEdit = await repo.updateTabMetadata(tabA.logicalId, { title: 'Edit 2', url: 'https://edit2.example/' });
    await secondEdit.materialized;
    const secondOutbox = (await outboxRows(driver)).find(row => row.logicalId === tabA.logicalId);
    const moveB = await repo.moveNodes([tabB.logicalId], session.sessionId, { anchorLogicalId: tabA.logicalId, relation: 'before' });
    await moveB.materialized;
    assert.ok(secondOutbox.seq > firstOutbox.seq, 'newer outbox row received higher seq');
    const outboxB = (await outboxRows(driver)).find(row => row.logicalId === tabB.logicalId);
    assert.ok(outboxB && outboxB.dirtyPosition);
    updateGate.resolve();
    await ackEntered.promise;
    // While the completion acknowledgement holds domain.runExclusive, a further mutation must not materialize.
    let duringAckSettled = false;
    const duringAckReceiptPromise = repo.updateTabMetadata(tabB.logicalId, { title: 'During ack', url: 'https://during-ack.example/' });
    duringAckReceiptPromise.then(() => { duringAckSettled = true; }, () => { duringAckSettled = true; });
    await sleep(15);
    assert.equal(duringAckSettled, false, 'domain.runExclusive blocks later repository planning/materialization during ack');
    ackGate.resolve();
    await flushPromise;
    gateway.update = originalUpdate;
    const duringAckReceipt = await duringAckReceiptPromise;
    await duringAckReceipt.materialized;
    // Earlier completion must not delete the newer outbox rows it did not export.
    const afterFirstFlushOutbox = await outboxRows(driver);
    const survivingA = afterFirstFlushOutbox.find(row => row.logicalId === tabA.logicalId);
    assert.ok(survivingA, 'newer outbox row for A survives earlier ack');
    assert.equal(survivingA.seq, secondOutbox.seq);
    assert.ok(afterFirstFlushOutbox.some(row => row.logicalId === tabB.logicalId));
    const bookmarkAAfterFirst = await gateway.get(linkA.bookmarkId);
    assert.equal(bookmarkAAfterFirst.title, 'Edit 1', 'first pass wrote the content it had loaded');
    const secondFlush = await coordinator.flushNow();
    assert.equal(secondFlush.lastError, null);
    const bookmarkAFinal = await gateway.get(linkA.bookmarkId);
    assert.equal(bookmarkAFinal.id, linkA.bookmarkId);
    assert.equal(bookmarkAFinal.title, 'Edit 2');
    assert.equal(bookmarkAFinal.url, 'https://edit2.example/');
    const sessionFolder = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId).bookmarkContainerId;
    const children = await gateway.getChildren(sessionFolder);
    assert.deepEqual(children.map(child => child.id), [linkB.bookmarkId, linkA.bookmarkId], 'local move B before A converged');
    assert.equal((await gateway.get(linkB.bookmarkId)).title, 'During ack');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0, 'own writes produce zero conflicts');
    assert.deepEqual((await driver.readAll('nodes')).map(node => node.logicalId).sort(), [tabA.logicalId, tabB.logicalId].sort(), 'logical IDs stable');
    void simulator;
});

test('integration 4: disable then re-enable with real pipeline makes zero bookmark calls while disabled and exports latest IDB state', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, counted, coordinator } = harness;
    const session = await createSession(repo, 'Disable');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://initial.example/', 'Initial');
    await coordinator.init();
    await coordinator.flushNow();
    const link = (await shadowLinks(driver)).find(candidate => candidate.logicalId === tab.logicalId);
    await coordinator.setEnabled(false);
    counted.resetCounts();
    const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'Local newest', url: 'https://local-newest.example/' });
    await edit.materialized;
    const newTab = await createTab(repo, session.sessionId, session.sessionId, 'https://created-disabled.example/', 'Created disabled');
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    assert.equal(counted.totalCalls(), 0, 'disabled coordinator makes zero bookmark API calls');
    const disabledOutbox = await outboxRows(driver);
    assert.ok(disabledOutbox.some(row => row.logicalId === tab.logicalId));
    assert.ok(disabledOutbox.some(row => row.logicalId === newTab.logicalId));
    assert.equal((await gateway.get(link.bookmarkId)).title, 'Initial', 'bookmark stays stale while disabled');
    // External stale bookmark edit while disabled is ignored by shadow and must not overwrite IDB on re-enable.
    await simulator.update(link.bookmarkId, { title: 'Stale external', url: 'https://stale.example/' });
    counted.resetCounts();
    await coordinator.setEnabled(true);
    const reenabled = await gateway.get(link.bookmarkId);
    assert.equal(reenabled.id, link.bookmarkId, 're-enable updates existing bookmark in place');
    assert.equal(reenabled.title, 'Local newest');
    assert.equal(reenabled.url, 'https://local-newest.example/');
    const createdLink = (await shadowLinks(driver)).find(candidate => candidate.logicalId === newTab.logicalId);
    assert.ok(createdLink);
    const createdBookmark = await gateway.get(createdLink.bookmarkId);
    assert.equal(createdBookmark.title, 'Created disabled');
    assert.equal(createdBookmark.url, 'https://created-disabled.example/');
    assert.equal((await outboxRows(driver)).length, 0);
    const node = await repo.getNode(tab.logicalId);
    assert.equal(node.title, 'Local newest', 'stale bookmark never overwrote newer IDB');
    assert.equal(node.url, 'https://local-newest.example/');
    assert.ok(counted.writeCalls() > 0);
});

test('integration 5: external bookmark edit imports through real repository for unmounted node and records conflict for live node', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'External');
    const unmounted = await createTab(repo, session.sessionId, session.sessionId, 'https://unmounted.example/', 'Unmounted');
    const live = await createTab(repo, session.sessionId, session.sessionId, 'https://live.example/', 'Live');
    const attach = await repo.attachLive({
        nativeTabId: 501,
        windowId: 1,
        groupId: -1,
        url: 'https://live.example/',
        title: 'Live',
        index: 0
    }, live.logicalId);
    await attach.materialized;
    await coordinator.init();
    await coordinator.flushNow();
    const links = await shadowLinks(driver);
    const unmountedLink = links.find(link => link.logicalId === unmounted.logicalId);
    const liveLink = links.find(link => link.logicalId === live.logicalId);
    await simulator.update(unmountedLink.bookmarkId, { title: 'External unmounted', url: 'https://external-unmounted.example/' });
    await waitForInbox(driver, row => row.key === `node:${unmountedLink.bookmarkId}` && row.dirtyContent, 'unmounted inbox row');
    await coordinator.reconcileInboxNow();
    const nodeAfter = await repo.getNode(unmounted.logicalId);
    assert.equal(nodeAfter.title, 'External unmounted');
    assert.equal(nodeAfter.url, 'https://external-unmounted.example/');
    assert.equal((await outboxRows(driver)).length, 0, 'external import creates no outbox row');
    const linkAfter = (await shadowLinks(driver)).find(link => link.logicalId === unmounted.logicalId);
    assert.equal(linkAfter.baseTitle, 'External unmounted');
    assert.equal(linkAfter.baseUrl, 'https://external-unmounted.example/');
    assert.equal(linkAfter.lastExportedRevision, nodeAfter.revision);
    // Live node external URL edit must never navigate/import into the node and must record a pending conflict.
    const liveBefore = await repo.getNode(live.logicalId);
    const liveLinksBefore = await repo.getLiveLinksForLogical(live.logicalId);
    await simulator.update(liveLink.bookmarkId, { title: 'External live', url: 'https://external-live.example/' });
    await waitForInbox(driver, row => row.key === `node:${liveLink.bookmarkId}` && row.dirtyContent, 'live inbox row');
    await coordinator.reconcileInboxNow();
    const liveAfter = await repo.getNode(live.logicalId);
    assert.equal(liveAfter.title, liveBefore.title, 'live node title unchanged');
    assert.equal(liveAfter.url, liveBefore.url, 'live node URL unchanged');
    assert.deepEqual(await repo.getLiveLinksForLogical(live.logicalId), liveLinksBefore, 'live attachment never auto-navigated');
    const conflicts = (await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending' && conflict.type === 'content');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].logicalId, live.logicalId);
    assert.equal(conflicts[0].externalSnapshot.title, 'External live');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await gateway.get(liveLink.bookmarkId)).url, 'https://external-live.example/', 'external bookmark value retained pending resolution');
});

test('integration 6: external reorder during local dirty edit reconciles clean order and preserves local intent without losing outbox', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'Reorder');
    const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
    const tabB = await createTab(repo, session.sessionId, session.sessionId, 'https://b.example/', 'B');
    const tabC = await createTab(repo, session.sessionId, session.sessionId, 'https://c.example/', 'C');
    await coordinator.init();
    await coordinator.flushNow();
    const links = await shadowLinks(driver);
    const bmA = links.find(link => link.logicalId === tabA.logicalId).bookmarkId;
    const bmB = links.find(link => link.logicalId === tabB.logicalId).bookmarkId;
    const bmC = links.find(link => link.logicalId === tabC.logicalId).bookmarkId;
    const sessionFolder = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId).bookmarkContainerId;
    assert.deepEqual((await gateway.getChildren(sessionFolder)).map(child => child.id), [bmA, bmB, bmC]);
    // External reorder to [C, A, B].
    await simulator.reorderChildren(sessionFolder, [bmC, bmA, bmB]);
    await waitForInbox(driver, row => row.key === `container:${sessionFolder}` && row.dirtyReorder, 'container reorder inbox row');
    // Local dirty edit + local position intent: move C after A and edit C content.
    const editC = await repo.updateTabMetadata(tabC.logicalId, { title: 'C edited', url: 'https://c-edited.example/' });
    await editC.materialized;
    const moveC = await repo.moveNodes([tabC.logicalId], session.sessionId, { anchorLogicalId: tabA.logicalId, relation: 'after' });
    await moveC.materialized;
    assert.equal((await orderedLogicalIds(repo, session.sessionId)).join('|'), [tabA.logicalId, tabC.logicalId, tabB.logicalId].join('|'));
    assert.ok((await outboxRows(driver)).some(row => row.logicalId === tabC.logicalId));
    await coordinator.flushNow();
    const finalBookmarks = await gateway.getChildren(sessionFolder);
    assert.deepEqual(finalBookmarks.map(child => child.id), [bmA, bmC, bmB], 'clean items keep external relative order while dirty C stays after A');
    assert.equal((await gateway.get(bmC)).title, 'C edited');
    assert.equal((await gateway.get(bmC)).url, 'https://c-edited.example/');
    assert.deepEqual((await orderedLogicalIds(repo, session.sessionId)).join('|'), [tabA.logicalId, tabC.logicalId, tabB.logicalId].join('|'));
    assert.equal((await outboxRows(driver)).length, 0, 'no lost outbox and no residual rows');
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    const resolvedOrderMerges = (await driver.readAll('shadowConflicts')).filter(conflict => conflict.type === 'folder' && conflict.status === 'resolved');
    assert.ok(resolvedOrderMerges.length >= 1);
});

test('integration 7: C-INT session-folder delete-logical clears tombstones, removes session bookmarks safely and preserves external additions', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'DeleteMe');
    const group = await createGroup(repo, session.sessionId, session.sessionId, 'Doomed', 'red');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://delete-me.example/', 'DeleteMe tab');
    const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://group-tab.example/', 'Group tab');
    await coordinator.init();
    await coordinator.flushNow();
    const root = await findRoot(gateway);
    const sessionContainer = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId);
    const sessionFolderId = sessionContainer.bookmarkContainerId;
    const groupLink = (await shadowLinks(driver)).find(link => link.logicalId === group.logicalId);
    const tabLink = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    const groupTabLink = (await shadowLinks(driver)).find(link => link.logicalId === groupTab.logicalId);
    // External addition inside the session folder that was never part of the session.
    const externalBookmark = await simulator.create({ parentId: sessionFolderId, title: 'External keep', url: 'https://external-keep.example/' });
    // Simulate a pending session-folder conflict for the still-existing folder (for example a restored/recorded conflict).
    await driver.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-delete-conflict',
            type: 'session-folder',
            logicalId: session.sessionId,
            bookmarkId: sessionFolderId,
            localSnapshot: { containerId: session.sessionId },
            externalSnapshot: { removed: true },
            baseSnapshot: sessionContainer,
            createdAt: 1000,
            status: 'pending'
        });
    });
    const resolved = await coordinator.resolveConflict('session-delete-conflict', 'delete-logical', { confirmed: true });
    assert.equal(resolved.status, 'resolved');
    assert.equal(await repo.getSession(session.sessionId), null, 'session record deleted');
    assert.equal(await repo.getNode(tab.logicalId), null);
    assert.equal(await repo.getNode(group.logicalId), null);
    // Session bookmarks/folders explicitly removed; missing folders skipped cleanly.
    assert.equal(await simulator.get(tabLink.bookmarkId).then(() => true, () => false), false, 'session tab bookmark removed');
    assert.equal(await simulator.get(groupTabLink.bookmarkId).then(() => true, () => false), false, 'group child bookmark removed');
    assert.equal(await simulator.get(groupLink.bookmarkId).then(() => true, () => false), false, 'group folder removed');
    assert.equal(await simulator.get(sessionFolderId).then(() => true, () => false), false, 'session folder removed');
    // External bookmark was preserved and moved to the session folder's parent root.
    const preservedExternal = await gateway.get(externalBookmark.id);
    assert.equal(preservedExternal.parentId, root.id, 'external addition moved to parent root instead of deleted');
    assert.equal((await outboxRows(driver)).length, 0, 'no tombstones or outbox rows survive session delete-logical');
    assert.equal((await shadowLinks(driver)).some(link => [tab.logicalId, group.logicalId, groupTab.logicalId].includes(link.logicalId)), false);
    assert.equal((await shadowContainers(driver)).some(container => container.containerId === session.sessionId || container.containerId === group.logicalId), false);
    // Repeated flush twice after cleanup is a harmless no-op that never recreates deleted session bookmarks.
    await coordinator.flushNow();
    await coordinator.flushNow();
    assert.equal(await simulator.get(sessionFolderId).then(() => true, () => false), false);
    assert.equal((await outboxRows(driver)).length, 0);
    await coordinator.dispose();

    // Variant: externally removed session folder (missing bookmarks) resolves cleanly without throwing.
    const h2 = await createHarness();
    const session2 = await createSession(h2.repo, 'MissingFolder');
    const tab2 = await createTab(h2.repo, session2.sessionId, session2.sessionId, 'https://missing.example/', 'Missing');
    await h2.coordinator.init();
    await h2.coordinator.flushNow();
    const folder2 = (await shadowContainers(h2.driver)).find(container => container.containerId === session2.sessionId).bookmarkContainerId;
    await h2.simulator.removeTree(folder2);
    await h2.coordinator._inboxQueue;
    await h2.coordinator.reconcileInboxNow();
    const conflict2 = (await h2.driver.readAll('shadowConflicts')).find(entry => entry.status === 'pending' && entry.type === 'session-folder');
    assert.ok(conflict2);
    const resolved2 = await h2.coordinator.resolveConflict(conflict2.conflictId, 'delete-logical', { confirmed: true });
    assert.equal(resolved2.status, 'resolved');
    assert.equal((await outboxRows(h2.driver)).length, 0, 'no tombstones for externally removed folder');
    assert.equal((await shadowLinks(h2.driver)).length, 0);
    assert.equal((await shadowContainers(h2.driver)).length, 0);
    await h2.coordinator.flushNow();
    void tab2;
});

test('integration 7b: C-INT stale delete tombstone after re-import/re-map never deletes fresh bookmark or link', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator, importer } = harness;
    const session = await createSession(repo, 'Original');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://witness.example/', 'Witness');
    await coordinator.init();
    await coordinator.flushNow();
    const root = await findRoot(gateway);
    const sessionFolder = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId).bookmarkContainerId;
    const oldLink = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    assert.ok(oldLink);
    const bookmarkId = oldLink.bookmarkId;
    // Local logical deletion leaves a delete tombstone for bookmarkId while the bookmark itself still exists.
    const deletion = await repo.deleteNodes([tab.logicalId]);
    await deletion.materialized;
    const tombstone = await driver.read('exportOutbox', tab.logicalId);
    assert.equal(tombstone.operation, 'delete');
    assert.equal(tombstone.bookmarkId, bookmarkId);
    // Fresh re-import/re-map of the same bookmark into another session (new session/logical IDs) with takeover.
    const other = await createSession(repo, 'Target');
    const restored = await importer.restoreSession({
        sessionId: other.sessionId,
        bookmarkFolderId: sessionFolder,
        confirmed: true,
        allowTakeover: true
    });
    assert.equal(restored.sessionId, other.sessionId);
    const newLink = (await shadowLinks(driver)).find(link => link.bookmarkId === bookmarkId);
    assert.ok(newLink, 'fresh bookmark link exists after restore');
    assert.notEqual(newLink.logicalId, tab.logicalId, 'fresh logicalId assigned');
    assert.equal(await driver.read('exportOutbox', tab.logicalId), undefined, 'stale tombstone cleared by import cleanup before flush');
    assert.equal(await driver.read('exportOutbox', newLink.logicalId), undefined, 'no tombstone for new logical node');
    await coordinator.flushNow();
    await coordinator.flushNow();
    assert.equal(await gateway.get(bookmarkId).then(() => true, () => false), true, 'fresh re-imported bookmark still exists after repeated flush');
    assert.equal((await gateway.get(bookmarkId)).url, 'https://witness.example/');
    assert.equal((await shadowLinks(driver)).find(link => link.bookmarkId === bookmarkId)?.logicalId, newLink.logicalId, 'new shadow link intact');
    assert.equal((await outboxRows(driver)).length, 0);
    // Defense in depth: inject a stale tombstone row after import to exercise _processDeleteRow's stale-row guard.
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: 'stale-deleted-logical',
            seq: 999999,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: { title: 'Witness', url: 'https://witness.example/', parentBookmarkId: sessionFolder },
            revision: 9
        });
    });
    await coordinator.flushNow();
    await coordinator.flushNow();
    assert.equal(await gateway.get(bookmarkId).then(() => true, () => false), true, 'stale tombstone never deletes reassigned bookmark');
    assert.equal((await gateway.get(bookmarkId)).url, 'https://witness.example/');
    assert.equal((await shadowLinks(driver)).find(link => link.bookmarkId === bookmarkId)?.logicalId, newLink.logicalId, 'stale tombstone never strips new link');
    assert.equal(await driver.read('exportOutbox', 'stale-deleted-logical'), undefined, 'stale tombstone acked conditionally');
    assert.equal((await outboxRows(driver)).length, 0);
    void root;
});

test('integration 8: brand-new empty repository session is mirrored automatically and receives later tabs inside its folder', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator } = harness;
    await coordinator.init();
    const fresh = await createSession(repo, 'Fresh Session');
    assert.equal((await outboxRows(driver)).length, 0, 'empty session creates no outbox rows');
    await coordinator.flushNow();
    const root = await findRoot(gateway);
    assert.ok(root, 'root folder created for empty session mirror');
    const sessionFolder = await findFolderByTitle(gateway, root.id, 'Fresh Session');
    assert.ok(sessionFolder, 'empty session subfolder created on first flush');
    assert.equal((await gateway.getChildren(sessionFolder.id)).length, 0);
    const container = await driver.read('shadowContainers', fresh.sessionId);
    assert.ok(container);
    assert.equal(container.bookmarkContainerId, sessionFolder.id);
    assert.equal(container.status, 'ok');
    assert.equal(container.baseOrderHash, null);
    // Creating a tab in that empty session exports inside the existing session folder, not the bar/root.
    const tab = await createTab(repo, fresh.sessionId, fresh.sessionId, 'https://fresh-tab.example/', 'Fresh tab');
    await coordinator.flushNow();
    const sessionChildren = await gateway.getChildren(sessionFolder.id);
    assert.equal(sessionChildren.length, 1);
    assert.equal(sessionChildren[0].url, 'https://fresh-tab.example/');
    assert.equal(sessionChildren[0].id, (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId).bookmarkId);
    assert.equal((await gateway.getChildren(root.id)).length, 1, 'tab not created at root level');
    assert.equal((await gateway.getChildren('1')).some(child => child.url === 'https://fresh-tab.example/'), false, 'tab not created on bookmarks bar');
    // Emptying the session (delete tab) keeps the session subfolder while the session exists.
    const deletion = await repo.deleteNodes([tab.logicalId]);
    await deletion.materialized;
    await coordinator.flushNow();
    assert.equal((await gateway.getChildren(sessionFolder.id)).length, 0);
    assert.equal(await simulator.get(sessionFolder.id).then(() => true, () => false), true, 'empty session folder retained');
    assert.ok(await driver.read('shadowContainers', fresh.sessionId));
    // Reuse: losing the shadowContainers row while the folder still exists reuses the same folder instead of duplicating.
    await driver.runTransaction(['shadowContainers'], 'readwrite', tx => tx.delete('shadowContainers', fresh.sessionId));
    await coordinator.flushNow();
    const reused = await driver.read('shadowContainers', fresh.sessionId);
    assert.equal(reused.bookmarkContainerId, sessionFolder.id, 'unclaimed folder with expected title reused');
    assert.equal((await gateway.getChildren(root.id)).filter(child => child.title === 'Fresh Session').length, 1);
});

test('integration 9: restore from bookmarks into fresh store restores tabs/groups/order with zero initial writes and resolves external delete conflict', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator, counted } = harness;
    const work = await createSession(repo, 'Work');
    const tabA = await createTab(repo, work.sessionId, work.sessionId, 'https://a.example/', 'A');
    const group = await createGroup(repo, work.sessionId, work.sessionId, 'Dev', 'blue');
    const tabG = await createTab(repo, work.sessionId, group.logicalId, 'https://g.example/', 'G');
    const tabB = await createTab(repo, work.sessionId, work.sessionId, 'https://b.example/', 'B');
    const personal = await createSession(repo, 'Personal');
    const tabP = await createTab(repo, personal.sessionId, personal.sessionId, 'https://p.example/', 'P');
    await coordinator.init();
    await coordinator.flushNow();
    const root = await findRoot(gateway);
    const bookmarkTreeBefore = JSON.stringify(await gateway.getSubTree(root.id));
    const oldLogicalIds = new Set((await driver.readAll('nodes')).map(node => node.logicalId));
    await coordinator.dispose();
    await harness.pipeline.close();
    // Simulated loss of domain data: brand-new empty store/repository, browser bookmarks remain.
    const freshDriver = new MemoryLogicalDriver();
    const freshPipeline = new MutationPipeline({ store: freshDriver, maxBatchSize: 64 });
    const freshRepo = new LogicalRepository({
        store: freshDriver,
        pipeline: freshPipeline,
        cacheSize: 64,
        createUuid: createUuidFactory('restored'),
        clock: createClock(9000)
    });
    await freshRepo.init();
    const freshGateway = gateway;
    const freshImporter = new BookmarkImporter({
        gateway: freshGateway,
        domain: freshRepo,
        shadowStore: freshDriver,
        now: createClock(9500),
        createUuid: createUuidFactory('restored-import')
    });
    const discovered = await freshImporter.discoverRoot();
    assert.equal(discovered.rootId, root.id);
    const imported = await freshImporter.importInitialFromBookmarks({ rootBookmarkId: root.id });
    assert.equal(imported.length, 2);
    const restoredSessions = await freshRepo.listSessions();
    assert.equal(restoredSessions.length, 2);
    const restoredNodes = await freshDriver.readAll('nodes');
    assert.equal(restoredNodes.filter(node => node.kind === 'tab').length, 4);
    assert.equal(restoredNodes.filter(node => node.kind === 'group').length, 1);
    assert.ok(restoredNodes.every(node => !oldLogicalIds.has(node.logicalId)), 'fresh UUID logical IDs after restore');
    assert.ok(restoredNodes.every(node => node.logicalId.startsWith('restored-import-')), 'importer allocated fresh UUIDs');
    const restoredWork = restoredSessions.find(session => session.name === 'Work');
    const restoredRootOrder = (await orderedLogicalIds(freshRepo, restoredWork.sessionId));
    assert.equal(restoredRootOrder.length, 3);
    const restoredGroup = restoredNodes.find(node => node.kind === 'group');
    assert.equal(restoredGroup.name, 'Dev');
    assert.deepEqual(await orderedLogicalIds(freshRepo, restoredGroup.logicalId), [restoredNodes.find(node => node.kind === 'tab' && node.title === 'G').logicalId]);
    const restoredLinks = await shadowLinks(freshDriver);
    const restoredContainers = await shadowContainers(freshDriver);
    assert.ok(restoredLinks.length >= 5);
    assert.equal(restoredContainers.length, 3, 'two session root containers plus one group container');
    assert.equal((await outboxRows(freshDriver)).length, 0);
    const freshCoordinator = new BookmarkShadowCoordinator({
        gateway: freshGateway,
        domain: freshRepo,
        shadowStore: freshDriver,
        timers: new FakeTimers(),
        clock: createClock(9900)
    });
    await freshCoordinator.init();
    counted.resetCounts();
    await freshCoordinator.flushNow();
    assert.equal(counted.writeCalls(), 0, 'initial flush after restore performs zero bookmark creates/moves/updates');
    assert.equal(JSON.stringify(await gateway.getSubTree(root.id)), bookmarkTreeBefore, 'restored mirror matches bookmark tree exactly');
    assert.equal((await outboxRows(freshDriver)).length, 0);
    // Delete a bookmark externally and confirm real coordinator conflict resolution restores it.
    const tabBLink = restoredLinks.find(link => link.kind === 'tab' && link.baseTitle === 'B');
    assert.ok(tabBLink);
    await simulator.remove(tabBLink.bookmarkId);
    await waitForInbox(freshDriver, row => row.key === `node:${tabBLink.bookmarkId}` && row.latestEventType === 'removed', 'deleted inbox row');
    await freshCoordinator.reconcileInboxNow();
    const deleteConflict = (await freshDriver.readAll('shadowConflicts')).find(conflict => conflict.status === 'pending' && conflict.type === 'delete' && conflict.logicalId === tabBLink.logicalId);
    assert.ok(deleteConflict);
    assert.ok(await freshRepo.getNode(tabBLink.logicalId), 'logical node retained pending confirmation');
    counted.resetCounts();
    const restoredBookmark = await freshCoordinator.resolveConflict(deleteConflict.conflictId, 'restore-bookmark');
    assert.equal(restoredBookmark.status, 'resolved');
    const newBookmark = await gateway.get(restoredBookmark.bookmarkId);
    assert.equal(newBookmark.title, 'B');
    assert.equal(newBookmark.url, 'https://b.example/');
    assert.equal((await shadowLinks(freshDriver)).find(link => link.logicalId === tabBLink.logicalId)?.bookmarkId, restoredBookmark.bookmarkId);
    await freshCoordinator.flushNow();
    assert.equal((await outboxRows(freshDriver)).length, 0);
    await freshCoordinator.dispose();
    await freshPipeline.close();
    void tabA; void tabG; void tabP; void tabB;
});

test('integration 10: coordinator restart over the same store/domain preserves persisted inbox and outbox and processes both', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator, clock } = harness;
    const session = await createSession(repo, 'Restart');
    const externalTab = await createTab(repo, session.sessionId, session.sessionId, 'https://external-target.example/', 'External target');
    const localTab = await createTab(repo, session.sessionId, session.sessionId, 'https://local-target.example/', 'Local target');
    await coordinator.init();
    await coordinator.flushNow();
    const links = await shadowLinks(driver);
    const externalLink = links.find(link => link.logicalId === externalTab.logicalId);
    const localLink = links.find(link => link.logicalId === localTab.logicalId);
    // Persist an inbox event (no reconciliation) and a materialized local outbox row before disposing the coordinator.
    await simulator.update(externalLink.bookmarkId, { title: 'External before restart', url: 'https://external-before-restart.example/' });
    await waitForInbox(driver, row => row.key === `node:${externalLink.bookmarkId}` && row.dirtyContent, 'persisted inbox row before restart');
    const localEdit = await repo.updateTabMetadata(localTab.logicalId, { title: 'Local pending before restart', url: 'https://local-pending.example/' });
    await localEdit.materialized;
    assert.ok((await driver.read('exportOutbox', localTab.logicalId)));
    assert.ok((await driver.read('bookmarkInbox', `node:${externalLink.bookmarkId}`)));
    await coordinator.dispose();
    // Worker restart: new coordinator instance on the same store and domain repository.
    const restarted = new BookmarkShadowCoordinator({
        gateway,
        domain: repo,
        shadowStore: driver,
        timers: new FakeTimers(),
        clock
    });
    await restarted.init();
    await restarted.flushNow();
    const externalNode = await repo.getNode(externalTab.logicalId);
    assert.equal(externalNode.title, 'External before restart');
    assert.equal(externalNode.url, 'https://external-before-restart.example/');
    const localBookmark = await gateway.get(localLink.bookmarkId);
    assert.equal(localBookmark.title, 'Local pending before restart');
    assert.equal(localBookmark.url, 'https://local-pending.example/');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('bookmarkInbox')).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    await restarted.dispose();
});

test('integration 11: group item metadata edit after external folder move never renames moved folder; mapping recreated under session folder', async () => {
    for (const reconcileBeforeFlush of [false, true]) {
        const harness = await createHarness({ uuidPrefix: `group-meta-${reconcileBeforeFlush}` });
        const { repo, driver, gateway, simulator, coordinator } = harness;
        const session = await createSession(repo, `GroupMeta-${reconcileBeforeFlush}`);
        const group = await createGroup(repo, session.sessionId, session.sessionId, 'Original', 'blue');
        const child = await createTab(repo, session.sessionId, group.logicalId, 'https://child.example/', 'Child');
        await coordinator.init();
        await coordinator.flushNow();
        const sessionFolder = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId).bookmarkContainerId;
        const oldGroupLink = (await shadowLinks(driver)).find(link => link.logicalId === group.logicalId);
        const oldGroupFolderId = oldGroupLink.bookmarkId;
        const oldChildBookmarkId = (await shadowLinks(driver)).find(link => link.logicalId === child.logicalId).bookmarkId;
        await simulator.move(oldGroupFolderId, { parentId: '1', index: 0 });
        await coordinator._inboxQueue;
        if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
        const metaReceipt = await repo.updateGroupMeta(group.logicalId, { name: 'Renamed', color: 'red' });
        await metaReceipt.materialized;
        await coordinator.flushNow();
        const movedFolder = await gateway.get(oldGroupFolderId);
        assert.equal(movedFolder.parentId, '1');
        assert.equal(movedFolder.title, 'Original [blue]', 'externally moved folder is not rewritten as our own');
        assert.deepEqual((await gateway.getChildren(oldGroupFolderId)).map(item => item.id), [oldChildBookmarkId], 'no local writes into moved folder');
        const newGroupContainer = (await shadowContainers(driver)).find(container => container.containerId === group.logicalId);
        assert.ok(newGroupContainer && newGroupContainer.status === 'ok');
        assert.notEqual(newGroupContainer.bookmarkContainerId, oldGroupFolderId);
        const newGroupFolder = await gateway.get(newGroupContainer.bookmarkContainerId);
        assert.equal(newGroupFolder.parentId, sessionFolder);
        assert.equal(newGroupFolder.title, 'Renamed [red]');
        assert.equal((await shadowLinks(driver)).find(link => link.logicalId === group.logicalId).baseParentBookmarkId, sessionFolder);
        // A later local child edit exports into the newly recreated group folder, never the externally moved folder.
        const childEdit = await repo.updateTabMetadata(child.logicalId, { title: 'Child edited', url: 'https://child-edited.example/' });
        await childEdit.materialized;
        await coordinator.flushNow();
        const newChildLink = (await shadowLinks(driver)).find(link => link.logicalId === child.logicalId);
        assert.ok(newChildLink);
        assert.notEqual(newChildLink.bookmarkId, oldChildBookmarkId);
        assert.equal((await gateway.get(newChildLink.bookmarkId)).parentId, newGroupFolder.id);
        assert.equal((await gateway.get(newChildLink.bookmarkId)).title, 'Child edited');
        assert.equal((await gateway.get(oldChildBookmarkId)).title, 'Child', 'externally moved folder child remains untouched');
        assert.equal((await outboxRows(driver)).length, 0);
        await coordinator.dispose();
        await harness.pipeline.close();
    }
});

test('integration 12: external cross-container bookmark move refreshes lastExportedRevision to moved node revision', async () => {
    const harness = await createHarness();
    const { repo, driver, gateway, simulator, coordinator, counted } = harness;
    const s1 = await createSession(repo, 'MoveSource');
    const s2 = await createSession(repo, 'MoveTarget');
    const tab = await createTab(repo, s1.sessionId, s1.sessionId, 'https://moved.example/', 'Moved');
    await coordinator.init();
    await coordinator.flushNow();
    const link = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    const targetFolder = (await shadowContainers(driver)).find(container => container.containerId === s2.sessionId).bookmarkContainerId;
    const initialRevision = link.lastExportedRevision;
    await simulator.move(link.bookmarkId, { parentId: targetFolder, index: 0 });
    await waitForInbox(driver, row => row.key === `node:${link.bookmarkId}` && row.latestEventType === 'moved', 'moved inbox row');
    await coordinator.reconcileInboxNow();
    const movedNode = await repo.getNode(tab.logicalId);
    const movedLink = (await shadowLinks(driver)).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(movedNode.containerId, s2.sessionId);
    assert.equal(movedNode.sessionId, s2.sessionId);
    assert.ok(movedNode.revision > initialRevision);
    assert.equal(movedLink.baseParentBookmarkId, targetFolder);
    assert.equal(movedLink.lastExportedRevision, movedNode.revision, 'applyExternalMove refreshes lastExportedRevision to refreshed node revision');
    assert.equal((await outboxRows(driver)).length, 0, 'external move import writes no outbox row');
    counted.resetCounts();
    await coordinator.flushNow();
    assert.equal(counted.writeCalls(), 0);
    assert.equal((await gateway.get(link.bookmarkId)).parentId, targetFolder);
});

test('integration 13: nested-group takeover removes all old conflicting session containers/links only after success', async () => {
    const harness = await createHarness({ uuidPrefix: 'takeover' });
    const { repo, driver, gateway, simulator, coordinator, importer } = harness;
    const work = await createSession(repo, 'TakeoverTarget');
    const workTab = await createTab(repo, work.sessionId, work.sessionId, 'https://work-target.example/', 'Work target');
    const other = await createSession(repo, 'TakeoverSource');
    const outer = await createGroup(repo, other.sessionId, other.sessionId, 'Outer', 'blue');
    const inner = await createGroup(repo, other.sessionId, outer.logicalId, 'Inner', 'red');
    const outerTab = await createTab(repo, other.sessionId, outer.logicalId, 'https://outer-tab.example/', 'Outer tab');
    const innerTab = await createTab(repo, other.sessionId, inner.logicalId, 'https://inner-tab.example/', 'Inner tab');
    await coordinator.init();
    await coordinator.flushNow();
    const otherFolder = (await shadowContainers(driver)).find(container => container.containerId === other.sessionId).bookmarkContainerId;
    const linksBefore = structuredClone(await shadowLinks(driver));
    const containersBefore = structuredClone(await shadowContainers(driver));
    const otherOldContainerIds = [other.sessionId, outer.logicalId, inner.logicalId];
    assert.ok(containersBefore.some(container => container.containerId === inner.logicalId && container.bookmarkContainerId));
    // Failure during domain import leaves the conflicting session's nested containers/links intact.
    const originalImport = repo.importBookmarkPlan.bind(repo);
    let failOnce = true;
    repo.importBookmarkPlan = async plan => {
        if (failOnce) {
            failOnce = false;
            throw new Error('simulated takeover import failure');
        }
        return originalImport(plan);
    };
    await assert.rejects(
        importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder, confirmed: true, allowTakeover: true }),
        /simulated takeover import failure/
    );
    repo.importBookmarkPlan = originalImport;
    assert.deepEqual(await shadowLinks(driver), linksBefore, 'failed takeover leaves all shadowLinks untouched');
    assert.deepEqual(await shadowContainers(driver), containersBefore, 'failed takeover leaves all nested shadowContainers untouched');
    // Successful takeover replaces work session data with other folder subtree and removes every old conflicting mapping.
    const restored = await importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder, confirmed: true, allowTakeover: true });
    assert.equal(restored.sessionId, work.sessionId);
    assert.equal(restored.bookmarkFolderId, otherFolder);
    const containersAfter = await shadowContainers(driver);
    const linksAfter = await shadowLinks(driver);
    for (const oldContainerId of otherOldContainerIds) {
        assert.equal(containersAfter.some(container => container.containerId === oldContainerId), false, `old container ${oldContainerId} removed`);
    }
    assert.equal(containersAfter.some(container => container.status !== 'ok'), false);
    const restoredNodes = await driver.getAllByIndex('nodes', 'bySessionId', work.sessionId);
    assert.equal(containersAfter.length, 1 + restoredNodes.filter(node => node.kind === 'group').length, 'one container per session root + new group nodes only');
    const restoredLogicalIds = new Set(restoredNodes.map(node => node.logicalId));
    assert.ok(restoredNodes.some(node => node.title === 'Inner tab'));
    assert.ok(restoredNodes.some(node => node.kind === 'group' && node.name === 'Inner'));
    assert.ok(linksAfter.every(link => restoredLogicalIds.has(link.logicalId)), 'every shadowLink belongs to newly imported nodes only');
    assert.equal(linksAfter.length, restoredNodes.length);
    const newGroupContainers = containersAfter.filter(container => container.containerId !== work.sessionId);
    const groupFolderIds = newGroupContainers.map(container => container.bookmarkContainerId);
    assert.equal(new Set(groupFolderIds).size, groupFolderIds.length, 'no duplicate stale group folder containers');
    for (const container of newGroupContainers) {
        assert.ok(linksAfter.some(link => link.logicalId === container.containerId && link.bookmarkId === container.bookmarkContainerId));
    }
    assert.equal((await outboxRows(driver)).length, 0);
    await coordinator.dispose();
    void simulator; void gateway; void workTab; void outerTab; void innerTab;
});

test('integration 14: session-folder delete-logical outbox cleanup is scoped to deleted session logicalIds and keeps unrelated session rows', async () => {
    const harness = await createHarness({ uuidPrefix: 'delete-guard' });
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const s1 = await createSession(repo, 'DeleteScoped');
    const tab1 = await createTab(repo, s1.sessionId, s1.sessionId, 'https://s1.example/', 'S1 tab');
    const s2 = await createSession(repo, 'Survivor');
    const tab2 = await createTab(repo, s2.sessionId, s2.sessionId, 'https://s2.example/', 'S2 tab');
    await coordinator.init();
    await coordinator.flushNow();
    const containers = await shadowContainers(driver);
    const s1Container = containers.find(container => container.containerId === s1.sessionId);
    const s1Folder = s1Container.bookmarkContainerId;
    const links = await shadowLinks(driver);
    const link1 = links.find(link => link.logicalId === tab1.logicalId);
    const link2 = links.find(link => link.logicalId === tab2.logicalId);
    assert.ok(link1 && link2);
    // A live outbox upsert row for session s2 whose bookmarkId is rewritten to a stale detached ID that also appears in
    // session s1's delete cleanup candidates: cleanup must match by logicalId set membership, not by bookmarkId.
    const edit2 = await repo.updateTabMetadata(tab2.logicalId, { title: 'S2 edited', url: 'https://s2-edited.example/' });
    await edit2.materialized;
    const originalRow = await driver.read('exportOutbox', tab2.logicalId);
    assert.ok(originalRow);
    const staleCollisionRow = { ...originalRow, bookmarkId: link1.bookmarkId };
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', staleCollisionRow);
    });
    await driver.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'delete-scoped-conflict',
            type: 'session-folder',
            logicalId: s1.sessionId,
            bookmarkId: s1Folder,
            localSnapshot: { containerId: s1.sessionId },
            externalSnapshot: { removed: true },
            baseSnapshot: s1Container,
            createdAt: 1000,
            status: 'pending'
        });
    });
    const resolved = await coordinator.resolveConflict('delete-scoped-conflict', 'delete-logical', { confirmed: true });
    assert.equal(resolved.status, 'resolved');
    assert.equal(await repo.getSession(s1.sessionId), null);
    // The surviving session s2 row keeps its exact seq and payload; deleted session s1 rows are gone.
    assert.deepEqual(await driver.read('exportOutbox', tab2.logicalId), staleCollisionRow, 'unrelated session outbox row survives untouched');
    assert.equal(await driver.read('exportOutbox', tab1.logicalId), undefined, 'deleted session outbox row removed');
    await coordinator.flushNow();
    assert.equal(await simulator.get(s1Folder).then(() => true, () => false), false, 'deleted session bookmark stays removed');
    const s2Bookmark = await gateway.get(link2.bookmarkId);
    assert.equal(s2Bookmark.title, 'S2 edited');
    assert.equal(s2Bookmark.url, 'https://s2-edited.example/');
    assert.equal((await outboxRows(driver)).length, 0);
    await coordinator.dispose();
});

test('integration 15: forceNewSession requires allowTakeover for a bound folder, clears stale outbox rows, and stale bookmarkId rows never touch another live mapping', async () => {
    const harness = await createHarness({ uuidPrefix: 'force-new' });
    const { repo, driver, gateway, simulator, coordinator, importer } = harness;
    const original = await createSession(repo, 'Reused');
    const keepTab = await createTab(repo, original.sessionId, original.sessionId, 'https://keep.example/', 'Keep');
    const dropTab = await createTab(repo, original.sessionId, original.sessionId, 'https://drop.example/', 'Drop');
    await coordinator.init();
    await coordinator.flushNow();
    const root = await findRoot(gateway);
    const folderId = (await shadowContainers(driver)).find(container => container.containerId === original.sessionId).bookmarkContainerId;
    const linksBefore = await shadowLinks(driver);
    const keepBookmarkId = linksBefore.find(link => link.logicalId === keepTab.logicalId).bookmarkId;
    const dropBookmarkId = linksBefore.find(link => link.logicalId === dropTab.logicalId).bookmarkId;
    // Pending old-session upsert and delete tombstone that reuse bookmark IDs contained in the imported folder.
    const pendingEdit = await repo.updateTabMetadata(keepTab.logicalId, { title: 'Old pending edit', url: 'https://old-pending.example/' });
    await pendingEdit.materialized;
    const pendingDelete = await repo.deleteNodes([dropTab.logicalId]);
    await pendingDelete.materialized;
    const oldUpsert = await driver.read('exportOutbox', keepTab.logicalId);
    const oldTombstone = await driver.read('exportOutbox', dropTab.logicalId);
    assert.equal(oldUpsert.operation, 'upsert');
    assert.equal(oldUpsert.bookmarkId, keepBookmarkId);
    assert.equal(oldTombstone.operation, 'delete');
    assert.equal(oldTombstone.bookmarkId, dropBookmarkId);
    // forceNewSession over an already-bound folder must not silently create a second session mapped to the same folder.
    await assert.rejects(
        importer.importInitialFromBookmarks({ rootBookmarkId: root.id, sessionFolderIds: [folderId], forceNewSession: true }),
        error => error?.code === 'BOOKMARK_FOLDER_ALREADY_BOUND'
    );
    assert.equal((await repo.listSessions()).length, 1, 'rejected forceNewSession imports nothing');
    assert.deepEqual(await shadowLinks(driver), linksBefore, 'rejected forceNewSession leaves shadow links untouched');
    assert.deepEqual(await driver.read('exportOutbox', keepTab.logicalId), oldUpsert, 'rejected forceNewSession leaves outbox untouched');
    // With explicit takeover the new session takes over the folder mapping and clears old superseded outbox rows.
    const imported = await importer.importInitialFromBookmarks({
        rootBookmarkId: root.id,
        sessionFolderIds: [folderId],
        forceNewSession: true,
        allowTakeover: true
    });
    assert.equal(imported.length, 1);
    const newSessionId = imported[0].sessionId;
    assert.notEqual(newSessionId, original.sessionId);
    const linksAfterImport = await shadowLinks(driver);
    const newKeepLink = linksAfterImport.find(link => link.bookmarkId === keepBookmarkId);
    const newDropLink = linksAfterImport.find(link => link.bookmarkId === dropBookmarkId);
    assert.ok(newKeepLink && newDropLink);
    assert.notEqual(newKeepLink.logicalId, keepTab.logicalId);
    assert.notEqual(newDropLink.logicalId, dropTab.logicalId);
    const containersAfterImport = await shadowContainers(driver);
    assert.equal(containersAfterImport.some(container => container.containerId === original.sessionId), false, 'old session container binding replaced');
    assert.equal(containersAfterImport.find(container => container.containerId === newSessionId).bookmarkContainerId, folderId);
    assert.equal(await driver.read('exportOutbox', keepTab.logicalId), undefined, 'old superseded upsert row cleared on takeover');
    assert.equal(await driver.read('exportOutbox', dropTab.logicalId), undefined, 'old delete tombstone cleared before export');
    // Defense in depth: a stale upsert row referencing the reused bookmarkId for the old logical node must not modify
    // the bookmark now mapped to the new logical node; a stale delete tombstone must not remove it either.
    const oldNode = await repo.getNode(keepTab.logicalId);
    assert.ok(oldNode, 'old session logical node remains saved but detached');
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: keepTab.logicalId,
            seq: 5000,
            operation: 'upsert',
            nodeKind: 'tab',
            bookmarkId: keepBookmarkId,
            dirtyContent: true,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: null,
            revision: oldNode.revision
        });
        tx.put('exportOutbox', {
            logicalId: 'stale-force-delete',
            seq: 5001,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId: dropBookmarkId,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: { title: 'Drop', url: 'https://drop.example/', parentBookmarkId: folderId },
            revision: 9
        });
    });
    await coordinator.flushNow();
    await coordinator.flushNow();
    const keepBookmark = await gateway.get(keepBookmarkId);
    assert.equal(keepBookmark.title, 'Keep', 'stale upsert row never overwrites bookmark owned by another live logicalId');
    assert.equal(keepBookmark.url, 'https://keep.example/');
    const dropBookmark = await gateway.get(dropBookmarkId);
    assert.equal(dropBookmark.title, 'Drop', 'stale tombstone row never deletes bookmark owned by another live logicalId');
    assert.equal(dropBookmark.url, 'https://drop.example/');
    const finalLinks = await shadowLinks(driver);
    assert.equal(finalLinks.find(link => link.bookmarkId === keepBookmarkId).logicalId, newKeepLink.logicalId);
    assert.equal(finalLinks.find(link => link.bookmarkId === dropBookmarkId).logicalId, newDropLink.logicalId);
    assert.equal(await gateway.get(keepBookmarkId).then(node => node.id), keepBookmarkId);
    assert.equal((await outboxRows(driver)).length, 0, 'no stale outbox row survives after flush');
    // The stale upsert for the old logical node is redirected to a distinct newly created bookmark in the old session folder.
    const oldSessionFolder = await driver.read('shadowContainers', original.sessionId);
    if (oldSessionFolder) {
        const oldChildren = await gateway.getChildren(oldSessionFolder.bookmarkContainerId);
        assert.equal(oldChildren.some(child => child.id === keepBookmarkId), false, 'old session folder never contains the taken-over bookmark');
        assert.ok(oldChildren.some(child => child.title === 'Old pending edit'), 'stale upsert created a fresh bookmark for the old logical node');
    }
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    void simulator;
    await coordinator.dispose();
});

test('integration 16: vanished ok session folder missed by inbox is recreated on flush with all groups/tabs re-mirrored and no stale links', async () => {
    const harness = await createHarness({ uuidPrefix: 'vanished-mirror' });
    const { repo, driver, gateway, simulator, coordinator, counted } = harness;
    const session = await createSession(repo, 'Vanished');
    const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
    const group = await createGroup(repo, session.sessionId, session.sessionId, 'Bucket', 'green');
    const tabG = await createTab(repo, session.sessionId, group.logicalId, 'https://g.example/', 'G');
    const tabB = await createTab(repo, session.sessionId, session.sessionId, 'https://b.example/', 'B');
    await coordinator.init();
    await coordinator.flushNow();
    const oldContainers = await shadowContainers(driver);
    const oldSessionContainer = oldContainers.find(container => container.containerId === session.sessionId);
    const oldGroupContainer = oldContainers.find(container => container.containerId === group.logicalId);
    const oldFolderId = oldSessionContainer.bookmarkContainerId;
    const oldGroupFolderId = oldGroupContainer.bookmarkContainerId;
    const oldLinks = await shadowLinks(driver);
    const oldBookmarkIds = new Set(oldLinks.map(link => link.bookmarkId));
    assert.ok(oldBookmarkIds.size >= 4);
    // Simulate a missed external deletion event: dispose the subscribed coordinator first, remove the whole folder
    // subtree directly, then restart a fresh coordinator over the same repository/store without any inbox row.
    await coordinator.dispose();
    await simulator.removeTree(oldFolderId);
    assert.equal(await simulator.get(oldFolderId).then(() => true, () => false), false);
    assert.equal((await driver.readAll('bookmarkInbox')).length, 0);
    const restarted = new BookmarkShadowCoordinator({
        gateway,
        domain: repo,
        shadowStore: driver,
        timers: harness.timers,
        clock: harness.clock
    });
    await restarted.init();
    const status = await restarted.flushNow();
    assert.equal(status.lastError, null);
    const root = await findRoot(gateway);
    const sessionFolders = await gateway.getChildren(root.id);
    assert.equal(sessionFolders.filter(folder => folder.title === 'Vanished').length, 1, 'exactly one replacement session folder');
    const newSessionFolder = sessionFolders.find(folder => folder.title === 'Vanished');
    assert.notEqual(newSessionFolder.id, oldFolderId);
    const newContainers = await shadowContainers(driver);
    const newSessionContainer = newContainers.find(container => container.containerId === session.sessionId);
    assert.equal(newSessionContainer.status, 'ok');
    assert.equal(newSessionContainer.bookmarkContainerId, newSessionFolder.id);
    const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
    assert.equal(newGroupContainer.status, 'ok');
    const newGroupFolder = await gateway.get(newGroupContainer.bookmarkContainerId);
    assert.equal(newGroupFolder.parentId, newSessionFolder.id);
    assert.equal(newGroupFolder.title, 'Bucket [green]');
    const newLinks = await shadowLinks(driver);
    assert.equal(newLinks.some(link => oldBookmarkIds.has(link.bookmarkId)), false, 'no stale dead bookmarkIds remain in shadowLinks');
    assert.equal(newLinks.length, 4, 'one link per group/tab');
    const bookmarkFor = logicalId => {
        const link = newLinks.find(candidate => candidate.logicalId === logicalId);
        assert.ok(link, `link for ${logicalId}`);
        return link.bookmarkId;
    };
    const bmA = bookmarkFor(tabA.logicalId);
    const bmG = bookmarkFor(tabG.logicalId);
    const bmGroup = bookmarkFor(group.logicalId);
    const bmB = bookmarkFor(tabB.logicalId);
    assert.equal(bmGroup, newGroupContainer.bookmarkContainerId);
    const folderA = await gateway.get(bmA);
    const folderG = await gateway.get(bmG);
    const folderB = await gateway.get(bmB);
    assert.equal(folderA.parentId, newSessionFolder.id);
    assert.equal(folderA.url, 'https://a.example/');
    assert.equal(folderG.parentId, newGroupFolder.id);
    assert.equal(folderG.url, 'https://g.example/');
    assert.equal(folderB.parentId, newSessionFolder.id);
    assert.equal(folderB.url, 'https://b.example/');
    assert.deepEqual((await gateway.getChildren(newSessionFolder.id)).map(child => child.id), [bmA, bmGroup, bmB]);
    assert.deepEqual((await gateway.getChildren(newGroupFolder.id)).map(child => child.id), [bmG]);
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    // Immediate repeat flush stays clean and does not duplicate the recreated folders/tabs.
    counted.resetCounts();
    await restarted.flushNow();
    assert.equal(counted.writeCalls(), 0);
    assert.deepEqual((await gateway.getChildren(newSessionFolder.id)).map(child => child.id), [bmA, bmGroup, bmB]);
    assert.equal(await simulator.get(oldFolderId).then(() => true, () => false), false);
    await restarted.dispose();
});

test('integration 17: missing tab bookmark for an existing shadow link is recreated on export with shadow link remapped in one transaction', async () => {
    const harness = await createHarness({ uuidPrefix: 'missing-item' });
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'MissingItem');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://original.example/', 'Original');
    await coordinator.init();
    await coordinator.flushNow();
    const sessionFolder = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId).bookmarkContainerId;
    const oldLink = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    const oldBookmarkId = oldLink.bookmarkId;
    // Simulate a missed external single-bookmark deletion: dispose the subscribed coordinator, remove only the tab
    // bookmark (folder survives), restart a fresh coordinator, then create dirty content that still carries the old ID.
    await coordinator.dispose();
    await simulator.remove(oldBookmarkId);
    const restarted = new BookmarkShadowCoordinator({
        gateway,
        domain: repo,
        shadowStore: driver,
        timers: harness.timers,
        clock: harness.clock
    });
    await restarted.init();
    const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'Recreated', url: 'https://recreated.example/' });
    await edit.materialized;
    const pendingRow = await driver.read('exportOutbox', tab.logicalId);
    assert.equal(pendingRow.bookmarkId, oldBookmarkId, 'outbox row still carries the dead bookmark id before export');
    await restarted.flushNow();
    const linkAfter = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
    assert.ok(linkAfter);
    assert.notEqual(linkAfter.bookmarkId, oldBookmarkId);
    assert.equal(await driver.read('shadowLinks', oldBookmarkId), undefined, 'old shadow link row deleted when remapped');
    const recreated = await gateway.get(linkAfter.bookmarkId);
    assert.equal(recreated.parentId, sessionFolder);
    assert.equal(recreated.title, 'Recreated');
    assert.equal(recreated.url, 'https://recreated.example/');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    await restarted.dispose();
});

test('integration 18: verified ok folder cache avoids repeat gateway.get on immediate flush while dirty child work still verifies and exports', async () => {
    const harness = await createHarness({ uuidPrefix: 'verified-cache' });
    const { repo, driver, gateway, coordinator } = harness;
    const session = await createSession(repo, 'CachedFolder');
    const group = await createGroup(repo, session.sessionId, session.sessionId, 'Nested', 'blue');
    const firstTab = await createTab(repo, session.sessionId, session.sessionId, 'https://first.example/', 'First');
    const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://group.example/', 'Group tab');
    await coordinator.init();
    await coordinator.flushNow();
    const containers = await shadowContainers(driver);
    const sessionFolderId = containers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
    const groupFolderId = containers.find(container => container.containerId === group.logicalId).bookmarkContainerId;
    assert.ok(await gateway.get(sessionFolderId));
    assert.ok(await gateway.get(groupFolderId));
    const getCalls = [];
    const originalGet = gateway.get.bind(gateway);
    gateway.get = async bookmarkId => {
        getCalls.push(String(bookmarkId));
        return originalGet(bookmarkId);
    };
    const countGetsFor = id => getCalls.filter(candidate => candidate === String(id)).length;
    // Immediate second flush on unchanged sessions reuses the in-memory verification cache: zero repeat gateway.get.
    await coordinator.flushNow();
    assert.equal(getCalls.length, 0, `unchanged immediate flush should not call gateway.get again: ${JSON.stringify(getCalls)}`);
    // Dirty child creation verifies its session/group folder chain exactly once per pass and exports into the folder.
    const createdTab = await createTab(repo, session.sessionId, session.sessionId, 'https://created.example/', 'Created');
    await coordinator.flushNow();
    assert.equal(countGetsFor(sessionFolderId), 1, 'dirty child pass verifies session folder at most once (shared per-pass cache)');
    assert.equal(countGetsFor(groupFolderId), 0, 'unchanged sibling group folder is not re-queried');
    const createdLink = (await shadowLinks(driver)).find(link => link.logicalId === createdTab.logicalId);
    assert.ok(createdLink);
    assert.equal((await gateway.get(createdLink.bookmarkId)).parentId, sessionFolderId);
    assert.equal((await gateway.get(createdLink.bookmarkId)).url, 'https://created.example/');
    // Dirty nested group child edit verifies both group and session folders at most once each in the same pass.
    getCalls.length = 0;
    const groupEdit = await repo.updateTabMetadata(groupTab.logicalId, { title: 'Group edited', url: 'https://group-edited.example/' });
    await groupEdit.materialized;
    await coordinator.flushNow();
    assert.equal(countGetsFor(groupFolderId), 1, 'dirty group container verified exactly once per pass');
    assert.equal(countGetsFor(sessionFolderId), 1, 'ancestor session container verified at most once per pass');
    assert.equal((await gateway.get((await shadowLinks(driver)).find(link => link.logicalId === groupTab.logicalId).bookmarkId)).title, 'Group edited');
    assert.equal((await outboxRows(driver)).length, 0);
    // Another clean flush after the dirty pass returns to zero repeat folder verification.
    getCalls.length = 0;
    await coordinator.flushNow();
    assert.equal(getCalls.length, 0, 'clean flush after dirty pass uses cached verification again');
    await coordinator.dispose();
});

test('integration 19: externally moved session folder is repaired into InfiniTabs root on dirty child flush before or after inbox reconcile', async () => {
    for (const reconcileBeforeFlush of [false, true]) {
        const harness = await createHarness({ uuidPrefix: `move-root-${reconcileBeforeFlush}` });
        const { repo, driver, gateway, simulator, coordinator } = harness;
        const session = await createSession(repo, 'MoveRoot');
        const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://move-root-original.example/', 'MoveRoot tab');
        await coordinator.init();
        await coordinator.flushNow();
        const root = await findRoot(gateway);
        assert.ok(root);
        const oldContainer = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId);
        const oldFolderId = oldContainer.bookmarkContainerId;
        const oldLink = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
        const oldBookmarkId = oldLink.bookmarkId;
        assert.equal((await gateway.get(oldFolderId)).parentId, root.id);
        // Reviewer witness: move the session subfolder externally under an unrelated bookmarks-bar folder.
        const otherFolder = await gateway.create({ parentId: '1', title: 'Other destination' });
        await simulator.move(oldFolderId, { parentId: otherFolder.id, index: 0 });
        await coordinator._inboxQueue;
        if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
        // Dirty child flush WITHOUT relying on the cross-pass TTL cache to notice the external move.
        const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'MoveRoot edited', url: 'https://move-root-edited.example/' });
        await edit.materialized;
        const status = await coordinator.flushNow();
        assert.equal(status.lastError, null);
        // The externally moved folder and its children stay untouched; the export detaches mappings instead of writing into it.
        const movedFolder = await gateway.get(oldFolderId);
        assert.equal(movedFolder.parentId, otherFolder.id, `reconcileBeforeFlush=${reconcileBeforeFlush}: moved folder stays at external parent`);
        assert.equal(movedFolder.title, 'MoveRoot');
        assert.deepEqual((await gateway.getChildren(oldFolderId)).map(child => child.id), [oldBookmarkId], 'no writes into externally moved session folder');
        const oldBookmark = await gateway.get(oldBookmarkId);
        assert.equal(oldBookmark.title, 'MoveRoot tab', 'old bookmark content untouched');
        assert.equal(oldBookmark.url, 'https://move-root-original.example/');
        // A fresh session folder is recreated directly under the InfiniTabs root and the tab is remapped inside it.
        const newContainer = (await shadowContainers(driver)).find(container => container.containerId === session.sessionId);
        assert.ok(newContainer && newContainer.status === 'ok');
        assert.notEqual(newContainer.bookmarkContainerId, oldFolderId, `reconcileBeforeFlush=${reconcileBeforeFlush}: new session folder id`);
        const newFolder = await gateway.get(newContainer.bookmarkContainerId);
        assert.equal(newFolder.parentId, root.id, 'recreated session folder is a direct child of InfiniTabs root');
        const newLink = (await shadowLinks(driver)).find(link => link.logicalId === tab.logicalId);
        assert.ok(newLink, 'tab remapped to new shadow link');
        assert.notEqual(newLink.bookmarkId, oldBookmarkId);
        assert.equal(newLink.baseParentBookmarkId, newFolder.id);
        const newTabBookmark = await gateway.get(newLink.bookmarkId);
        assert.equal(newTabBookmark.parentId, newFolder.id, 'tab bookmark lives inside the recreated session folder');
        assert.equal(newTabBookmark.title, 'MoveRoot edited');
        assert.equal(newTabBookmark.url, 'https://move-root-edited.example/');
        assert.equal(await driver.read('shadowLinks', oldBookmarkId), undefined, 'stale moved-folder shadow link removed');
        assert.equal((await outboxRows(driver)).length, 0);
        assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
        await coordinator.dispose();
        await harness.pipeline.close();
    }
});

test('integration 20 (witness A): externally deleted root with missed inbox event is recreated on one dirty flush and all containers/links rebuild under the new root', async () => {
    const harness = await createHarness({ uuidPrefix: 'root-deleted' });
    const { repo, driver, gateway, simulator, coordinator } = harness;
    const session = await createSession(repo, 'DeletedRoot');
    const tabA = await createTab(repo, session.sessionId, session.sessionId, 'https://a.example/', 'A');
    const group = await createGroup(repo, session.sessionId, session.sessionId, 'Bucket', 'green');
    const tabG = await createTab(repo, session.sessionId, group.logicalId, 'https://g.example/', 'G');
    await coordinator.init();
    const cleanStatus = await coordinator.flushNow();
    assert.equal(cleanStatus.lastError, null);
    const oldRoot = await findRoot(gateway);
    assert.ok(oldRoot);
    assert.equal(oldRoot.parentId, '1');
    const oldContainers = await shadowContainers(driver);
    const oldSessionFolderId = oldContainers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
    const oldGroupFolderId = oldContainers.find(container => container.containerId === group.logicalId).bookmarkContainerId;
    const oldLinks = await shadowLinks(driver);
    assert.equal(oldLinks.length, 3);
    const oldSubtreeIds = await collectSubtreeIds(gateway, oldRoot.id);
    assert.ok(oldSubtreeIds.has(oldSessionFolderId) && oldSubtreeIds.has(oldGroupFolderId));
    // External deletion through the raw simulator while subscribed; drain queued inbox persistence and wipe every
    // bookmarkInbox row so inbox reconciliation can never observe the deletion (simulating a missed removal event).
    await simulator.removeTree(oldRoot.id);
    await coordinator._inboxQueue;
    const pendingInboxRows = await driver.readAll('bookmarkInbox');
    assert.ok(pendingInboxRows.length > 0, 'simulator removal emitted events before we simulate the missed inbox');
    await driver.runTransaction(['bookmarkInbox'], 'readwrite', tx => {
        for (const row of pendingInboxRows) tx.delete('bookmarkInbox', row.key);
    });
    assert.equal((await driver.readAll('bookmarkInbox')).length, 0);
    assert.equal(await simulator.get(oldRoot.id).then(() => true, () => false), false);
    const writeCalls = spyOnGatewayWrites(gateway);
    // Dirty tab metadata materializes an outbox row; ONE flushNow must verify/recreate the root before mirror/export.
    const edit = await repo.updateTabMetadata(tabA.logicalId, { title: 'A after root delete', url: 'https://a-new.example/' });
    await edit.materialized;
    const status = await coordinator.flushNow();
    assert.equal(status.lastError, null);
    assert.equal(status.pendingOutboxCount, 0);
    assert.equal(status.pendingInboxCount, 0);
    // The deleted root was replaced directly under the bookmarks bar and no write tried to use any dead old ID.
    const newRoot = await findRoot(gateway);
    assert.ok(newRoot, 'root folder recreated under bookmarks bar');
    assert.notEqual(newRoot.id, oldRoot.id);
    assert.equal(newRoot.parentId, '1');
    assert.equal(writeCalls.some(call => call.targetId && oldSubtreeIds.has(call.targetId)), false, `no write targets old deleted subtree: ${JSON.stringify(writeCalls)}`);
    assert.equal(writeCalls.some(call => call.parentId && oldSubtreeIds.has(call.parentId)), false, `no create/move uses old deleted folder as parent: ${JSON.stringify(writeCalls)}`);
    // Session and nested group containers point at fresh folders inside the new live root tree.
    const newContainers = await shadowContainers(driver);
    const newSessionContainer = newContainers.find(container => container.containerId === session.sessionId);
    const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
    assert.ok(newSessionContainer && newSessionContainer.status === 'ok');
    assert.ok(newGroupContainer && newGroupContainer.status === 'ok');
    assert.notEqual(newSessionContainer.bookmarkContainerId, oldSessionFolderId);
    assert.notEqual(newGroupContainer.bookmarkContainerId, oldGroupFolderId);
    const newSessionFolder = await gateway.get(newSessionContainer.bookmarkContainerId);
    assert.equal(newSessionFolder.parentId, newRoot.id);
    assert.equal(newSessionFolder.title, 'DeletedRoot');
    const newGroupFolder = await gateway.get(newGroupContainer.bookmarkContainerId);
    assert.equal(newGroupFolder.parentId, newSessionFolder.id);
    assert.equal(newGroupFolder.title, 'Bucket [green]');
    // Every shadowLinks row references a live bookmark under the new root tree with a matching actual parent.
    const newLinks = await shadowLinks(driver);
    assert.equal(newLinks.length, 3);
    assert.equal(newLinks.some(link => oldSubtreeIds.has(link.bookmarkId)), false, 'zero stale shadowLinks rows point at old deleted bookmark IDs');
    const newSubtreeIds = await collectSubtreeIds(gateway, newRoot.id);
    for (const link of newLinks) {
        assert.ok(newSubtreeIds.has(link.bookmarkId), `link ${link.logicalId} bookmark lives under new root`);
        const liveBookmark = await gateway.get(link.bookmarkId);
        assert.equal(link.baseParentBookmarkId, liveBookmark.parentId, `link ${link.logicalId} base parent matches live parent`);
    }
    const linkA = newLinks.find(link => link.logicalId === tabA.logicalId);
    const linkG = newLinks.find(link => link.logicalId === tabG.logicalId);
    const linkGroup = newLinks.find(link => link.logicalId === group.logicalId);
    assert.equal(linkA.baseParentBookmarkId, newSessionFolder.id);
    assert.equal(linkG.baseParentBookmarkId, newGroupFolder.id);
    assert.equal(linkGroup.baseParentBookmarkId, newSessionFolder.id);
    const bookmarkA = await gateway.get(linkA.bookmarkId);
    assert.equal(bookmarkA.parentId, newSessionFolder.id);
    assert.equal(bookmarkA.title, 'A after root delete');
    assert.equal(bookmarkA.url, 'https://a-new.example/');
    const bookmarkG = await gateway.get(linkG.bookmarkId);
    assert.equal(bookmarkG.parentId, newGroupFolder.id);
    assert.equal(bookmarkG.title, 'G');
    assert.equal(bookmarkG.url, 'https://g.example/');
    assert.equal((await outboxRows(driver)).length, 0);
    assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
    await coordinator.dispose();
    await harness.pipeline.close();
});

test('integration 21 (witness B): externally moved root is replaced under bookmarks bar on a dirty flush without touching the moved subtree, with and without prior inbox reconcile', async () => {
    for (const reconcileBeforeFlush of [false, true]) {
        const harness = await createHarness({ uuidPrefix: `root-moved-${reconcileBeforeFlush}` });
        const { repo, driver, gateway, simulator, coordinator } = harness;
        const session = await createSession(repo, 'MovedRoot');
        const tab = await createTab(repo, session.sessionId, session.sessionId, 'https://moved-root-original.example/', 'MovedRoot tab');
        const group = await createGroup(repo, session.sessionId, session.sessionId, 'Nested', 'blue');
        const groupTab = await createTab(repo, session.sessionId, group.logicalId, 'https://nested-original.example/', 'Nested tab');
        await coordinator.init();
        const cleanStatus = await coordinator.flushNow();
        assert.equal(cleanStatus.lastError, null);
        const oldRoot = await findRoot(gateway);
        assert.ok(oldRoot);
        assert.equal(oldRoot.parentId, '1');
        const oldContainers = await shadowContainers(driver);
        const oldSessionFolderId = oldContainers.find(container => container.containerId === session.sessionId).bookmarkContainerId;
        const oldGroupFolderId = oldContainers.find(container => container.containerId === group.logicalId).bookmarkContainerId;
        const oldLinks = await shadowLinks(driver);
        assert.equal(oldLinks.length, 3);
        const oldSubtreeIds = await collectSubtreeIds(gateway, oldRoot.id);
        // Externally create an unrelated bar folder and move our root folder under it through the raw simulator.
        const other = await simulator.create({ parentId: '1', title: 'Other destination' });
        await simulator.move(oldRoot.id, { parentId: other.id, index: 0 });
        await coordinator._inboxQueue;
        const movedRoot = await gateway.get(oldRoot.id);
        assert.equal(movedRoot.parentId, other.id);
        if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
        // Snapshot the externally moved tree after move/reconcile so the flush must leave every byte untouched.
        const oldTreeBefore = JSON.stringify(await gateway.getSubTree(oldRoot.id));
        const writeCalls = spyOnGatewayWrites(gateway);
        // Dirty tab content update; ONE flushNow must notice the moved root, create a fresh root under bar '1', and
        // rebuild every session/group/tab mapping under it without writing into the externally moved old tree.
        const edit = await repo.updateTabMetadata(tab.logicalId, { title: 'MovedRoot edited', url: 'https://moved-root-edited.example/' });
        await edit.materialized;
        const status = await coordinator.flushNow();
        assert.equal(status.lastError, null);
        assert.equal(status.pendingOutboxCount, 0);
        // Fresh root created directly under bookmarks bar; old root stays externally moved with its subtree untouched.
        const newRoot = await findRoot(gateway);
        assert.ok(newRoot, `reconcile=${reconcileBeforeFlush}: fresh InfiniTabs root under bar`);
        assert.notEqual(newRoot.id, oldRoot.id);
        assert.equal(newRoot.parentId, '1');
        const oldRootAfter = await gateway.get(oldRoot.id);
        assert.equal(oldRootAfter.parentId, other.id, `reconcile=${reconcileBeforeFlush}: moved external root stays at external parent`);
        assert.equal(oldRootAfter.title, 'InfiniTabs Sessions');
        assert.equal(JSON.stringify(await gateway.getSubTree(oldRoot.id)), oldTreeBefore, `reconcile=${reconcileBeforeFlush}: moved old root subtree bytes untouched`);
        // Spy assertions: zero writes target old subtree IDs or use other/old root as destination parent.
        assert.equal(writeCalls.some(call => call.targetId && oldSubtreeIds.has(call.targetId)), false, `reconcile=${reconcileBeforeFlush}: no write targets old moved subtree: ${JSON.stringify(writeCalls)}`);
        assert.equal(writeCalls.some(call => call.parentId && (oldSubtreeIds.has(call.parentId) || call.parentId === other.id)), false, `reconcile=${reconcileBeforeFlush}: no create/move writes into other or old moved tree: ${JSON.stringify(writeCalls)}`);
        // Containers remapped under the fresh root; nested group under the fresh session folder.
        const newContainers = await shadowContainers(driver);
        const newSessionContainer = newContainers.find(container => container.containerId === session.sessionId);
        const newGroupContainer = newContainers.find(container => container.containerId === group.logicalId);
        assert.ok(newSessionContainer && newSessionContainer.status === 'ok');
        assert.ok(newGroupContainer && newGroupContainer.status === 'ok');
        assert.notEqual(newSessionContainer.bookmarkContainerId, oldSessionFolderId);
        assert.notEqual(newGroupContainer.bookmarkContainerId, oldGroupFolderId);
        const newSessionFolder = await gateway.get(newSessionContainer.bookmarkContainerId);
        assert.equal(newSessionFolder.parentId, newRoot.id, `reconcile=${reconcileBeforeFlush}: session folder direct child of new root`);
        assert.equal(newSessionFolder.title, 'MovedRoot');
        const newGroupFolder = await gateway.get(newGroupContainer.bookmarkContainerId);
        assert.equal(newGroupFolder.parentId, newSessionFolder.id);
        assert.equal(newGroupFolder.title, 'Nested [blue]');
        // Every shadowLinks row references a live bookmark under the new root tree, zero rows point into old subtree.
        const newLinks = await shadowLinks(driver);
        assert.equal(newLinks.length, 3);
        assert.equal(newLinks.some(link => oldSubtreeIds.has(link.bookmarkId)), false, `reconcile=${reconcileBeforeFlush}: zero shadowLinks rows reference moved old subtree bookmark IDs`);
        const newSubtreeIds = await collectSubtreeIds(gateway, newRoot.id);
        for (const link of newLinks) {
            assert.ok(newSubtreeIds.has(link.bookmarkId), `reconcile=${reconcileBeforeFlush}: link ${link.logicalId} bookmark under new root`);
            const liveBookmark = await gateway.get(link.bookmarkId);
            assert.equal(link.baseParentBookmarkId, liveBookmark.parentId, `reconcile=${reconcileBeforeFlush}: link ${link.logicalId} base parent matches live parent`);
        }
        const newTabLink = newLinks.find(link => link.logicalId === tab.logicalId);
        const newGroupTabLink = newLinks.find(link => link.logicalId === groupTab.logicalId);
        const newTabBookmark = await gateway.get(newTabLink.bookmarkId);
        assert.equal(newTabBookmark.parentId, newSessionFolder.id);
        assert.equal(newTabBookmark.title, 'MovedRoot edited');
        assert.equal(newTabBookmark.url, 'https://moved-root-edited.example/');
        const newGroupTabBookmark = await gateway.get(newGroupTabLink.bookmarkId);
        assert.equal(newGroupTabBookmark.parentId, newGroupFolder.id);
        assert.equal(newGroupTabBookmark.title, 'Nested tab');
        assert.equal((await outboxRows(driver)).length, 0);
        assert.equal((await driver.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending').length, 0);
        await coordinator.dispose();
        await harness.pipeline.close();
    }
});

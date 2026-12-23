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

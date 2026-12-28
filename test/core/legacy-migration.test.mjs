import test from 'node:test';
import assert from 'node:assert/strict';

import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';
import { BookmarkImporter, buildSessionImportPlan } from '../../src/core/bookmark-importer.js';
import { LogicalRepository } from '../../src/core/logical-repository.js';
import { SessionService } from '../../src/core/session-service.js';
import { runLegacyMigration } from '../../src/core/legacy-migration.js';

/** Rejects instead of hanging the suite when a lifecycle promise that must not block startup waits on migration. */
async function rejectAfter(promise, ms, label) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Polls a condition with a bounded deadline instead of relying on arbitrary sleeps. */
async function waitForCondition(condition, label, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const result = await condition();
        if (result) return result;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

/** Deterministic UUID-shaped ID factory so assertions can distinguish UUID sessions from legacy bookmark folder IDs. */
function createUuidFactory(prefix = '00000000-0000-4000-8000') {
    let counter = 0;
    return () => {
        counter += 1;
        return `${prefix}-${String(counter).padStart(12, '0')}`;
    };
}

/** Promise-based chrome.storage.local fake mirroring MV3 clone-on-read/write behavior and recording calls. */
class FakeStorageLocal {
    constructor(initial = {}) {
        this.data = structuredClone(initial);
        this.getCalls = [];
        this.setCalls = [];
    }

    async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        this.getCalls.push([...list]);
        const result = {};
        for (const key of list) {
            if (Object.prototype.hasOwnProperty.call(this.data, key)) result[key] = structuredClone(this.data[key]);
        }
        return result;
    }

    async set(items) {
        this.setCalls.push(structuredClone(items));
        for (const [key, value] of Object.entries(items)) this.data[key] = structuredClone(value);
    }
}

/** Tracks simulator calls without changing behavior; migration tests assert zero bookmark writes and unchanged trees. */
function instrumentSimulator(simulator) {
    const calls = [];
    const methods = ['create', 'update', 'move', 'remove', 'removeTree', 'reorderChildren', 'get', 'getChildren', 'getSubTree', 'getTree'];
    for (const method of methods) {
        const original = simulator[method].bind(simulator);
        simulator[method] = (...args) => {
            calls.push({ method, args: structuredClone(args) });
            return original(...args);
        };
    }
    const writes = () => calls.filter(call => ['create', 'update', 'move', 'remove', 'removeTree', 'reorderChildren'].includes(call.method));
    return { calls, writes };
}

function createForbiddenBookmarksProxy() {
    const fail = property => {
        throw new Error(`runLegacyMigration must not access chrome.bookmarks.${String(property)}`);
    };
    return new Proxy({}, {
        get: (_target, property) => fail(property),
        has: (_target, property) => fail(property),
        ownKeys: () => fail('ownKeys'),
        getOwnPropertyDescriptor: (_target, property) => fail(property)
    });
}

async function createHarness({ storageData = {}, simulator = null, repo = null, uuidPrefix = 'a' } = {}) {
    const resolvedSimulator = simulator ?? new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const instrumentation = instrumentSimulator(resolvedSimulator);
    let driver = repo?.store ?? null;
    if (!repo) {
        driver = new MemoryLogicalDriver();
        repo = new LogicalRepository({
            store: driver,
            cacheSize: 64,
            createUuid: createUuidFactory(`10000000-0000-4000-8000-${uuidPrefix}`),
            clock: () => 5000
        });
        await repo.init();
    }
    const gateway = new BookmarkGateway({ chrome: { bookmarks: resolvedSimulator } });
    const importer = new BookmarkImporter({
        gateway,
        domain: repo,
        shadowStore: driver,
        now: () => 4321,
        createUuid: createUuidFactory(`20000000-0000-4000-8000-${uuidPrefix}`)
    });
    const storage = new FakeStorageLocal(storageData);
    const logs = [];
    const logger = {
        log: (...args) => logs.push(args.join(' ')),
        warn: (...args) => logs.push(args.join(' ')),
        error: (...args) => logs.push(args.join(' '))
    };
    const chrome = { storage: { local: storage }, bookmarks: createForbiddenBookmarksProxy() };
    return { driver, repo, simulator: resolvedSimulator, instrumentation, gateway, importer, storage, logs, logger, chrome };
}

async function seedBookmarkTree(simulator) {
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const work = await simulator.create({ parentId: root.id, title: 'Work Session' });
    const workTab = await simulator.create({ parentId: work.id, title: 'Example', url: 'https://example.com/' });
    const group = await simulator.create({ parentId: work.id, title: 'Dev [blue]' });
    const groupTab = await simulator.create({ parentId: group.id, title: 'Docs', url: 'https://docs.example/' });
    const personal = await simulator.create({ parentId: root.id, title: 'Personal' });
    const personalTab = await simulator.create({ parentId: personal.id, title: 'News', url: 'https://news.example/' });
    return { root, work, workTab, group, groupTab, personal, personalTab };
}

async function createExistingSession(repo, name) {
    const receipt = await repo.createSession({ name });
    await receipt.materialized;
    return receipt.value.sessionId;
}

test('migrates legacy windowToSession bookmark folder IDs into UUID sessions without writing bookmarks', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const treeBefore = await simulator.getTree();
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': Number(seeded.personal.id) } }
    });
    harness.instrumentation.calls.length = 0;

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });

    const treeAfter = await simulator.getTree();
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 2);
    assert.equal(result.migratedSessions, 2);
    assert.equal(result.migratedWorkspaces, 0);
    assert.equal(result.migratedMruVisits, 0);
    assert.deepEqual(result.warnings, []);

    const windowMap = harness.storage.data.windowToSession;
    const workSessionId = windowMap['101'];
    const personalSessionId = windowMap['102'];
    assert.equal(typeof workSessionId, 'string');
    assert.equal(typeof personalSessionId, 'string');
    assert.notEqual(workSessionId, seeded.work.id);
    assert.notEqual(personalSessionId, seeded.personal.id);
    assert.notEqual(workSessionId, personalSessionId);

    const workSession = await harness.repo.getSession(workSessionId);
    const personalSession = await harness.repo.getSession(personalSessionId);
    assert.equal(workSession.name, 'Work Session');
    assert.equal(personalSession.name, 'Personal');

    const nodes = await harness.driver.readAll('nodes');
    const workNodes = nodes.filter(node => node.sessionId === workSessionId);
    const workTabNode = workNodes.find(node => node.kind === 'tab' && node.title === 'Example');
    const workGroupNode = workNodes.find(node => node.kind === 'group');
    const groupTabNode = workNodes.find(node => node.kind === 'tab' && node.title === 'Docs');
    assert.equal(workTabNode.url, 'https://example.com/');
    assert.equal(workGroupNode.name, 'Dev');
    assert.equal(workGroupNode.color, 'blue');
    assert.equal(groupTabNode.containerId, workGroupNode.logicalId);
    const personalNodes = nodes.filter(node => node.sessionId === personalSessionId);
    assert.equal(personalNodes.length, 1);
    assert.equal(personalNodes[0].title, 'News');
    assert.equal(personalNodes[0].url, 'https://news.example/');

    // Checkpoint persisted with completed folder IDs, done true and legacy->UUID map.
    const checkpoint = harness.storage.data['legacyMigration.v1'];
    assert.deepEqual(checkpoint, {
        completedLegacyFolderIds: [seeded.work.id, seeded.personal.id],
        done: true,
        sessionMap: { [seeded.work.id]: workSessionId, [seeded.personal.id]: personalSessionId },
        bookmarkRootScanDone: true
    });

    // Source bookmark folder tree untouched: identical tree snapshot and zero bookmark write calls.
    assert.deepEqual(treeAfter, treeBefore);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('deduplicates repeated legacy bindings and reuses a folder already mapped in shadowContainers', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.work.id, '103': seeded.personal.id } }
    });

    // Pre-import Personal through the real importer so its shadowContainers row already maps the bookmark folder to an existing UUID session.
    const existingMappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    assert.equal(existingMappings.length, 1);
    const existingPersonalSessionId = existingMappings[0].sessionId;
    assert.equal(existingMappings[0].bookmarkFolderId, seeded.personal.id);

    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    harness.instrumentation.calls.length = 0;

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });

    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 3);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(result.warnings, []);

    // Only Work is imported; Personal is resolved from shadowContainers and never imported a second time.
    assert.equal(importCalls.length, 1);
    assert.deepEqual(importCalls[0].sessionFolderIds, [seeded.work.id]);
    assert.equal(importCalls[0].forceNewSession, true);
    assert.equal(importCalls[0].allowTakeover, false);

    const windowMap = harness.storage.data.windowToSession;
    assert.equal(windowMap['101'], windowMap['102'], 'both legacy keys referencing Work resolve to one UUID session');
    assert.equal(windowMap['103'], existingPersonalSessionId);
    assert.notEqual(windowMap['101'], windowMap['103']);

    const sessions = await harness.repo.listSessions();
    assert.equal(sessions.length, 2, 'exactly one session per unique legacy bookmark folder');
    const checkpoint = harness.storage.data['legacyMigration.v1'];
    assert.equal(checkpoint.done, true);
    assert.deepEqual(checkpoint.sessionMap, {
        [seeded.work.id]: windowMap['101'],
        [seeded.personal.id]: existingPersonalSessionId
    });
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('reuses an existing shadowContainers mapping even when its bookmark folder status is missing-folder', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.personal.id } }
    });
    const mappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const existingSessionId = mappings[0].sessionId;
    await harness.driver.runTransaction(['shadowContainers'], 'readwrite', tx => {
        tx.put('shadowContainers', {
            containerId: existingSessionId,
            bookmarkContainerId: seeded.personal.id,
            baseOrderHash: null,
            status: 'missing-folder',
            updatedAt: 2
        });
    });
    let importCalls = 0;
    const spyImporter = {
        discoverRoot: args => harness.importer.discoverRoot(args),
        importInitialFromBookmarks: args => { importCalls += 1; return harness.importer.importInitialFromBookmarks(args); }
    };
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedSessions, 1);
    assert.equal(importCalls, 0);
    assert.equal(harness.storage.data.windowToSession['101'], existingSessionId);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.deepEqual(result.warnings, []);
});

test('resumes after an interruption midway through the second legacy session without duplicating sessions or partial rows', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });

    let partialSessionId = null;
    let partialLogicalId = null;
    let injected = false;
    const faultImporter = {
        discoverRoot: args => harness.importer.discoverRoot(args),
        importInitialFromBookmarks: async args => {
            if (!injected && Array.isArray(args.sessionFolderIds) && args.sessionFolderIds[0] === seeded.personal.id) {
                injected = true;
                // Simulate an import that committed partial rows under the checkpointed pending session id before throwing.
                partialSessionId = args.sessionId
                    ?? harness.storage.data['legacyMigration.v1.pendingImport']?.sessionId
                    ?? harness.storage.data['legacyMigration.v1']?.pendingImport?.sessionId;
                partialLogicalId = 'partial-personal-tab';
                await harness.driver.runTransaction(['sessions', 'nodes', 'shadowContainers', 'shadowLinks'], 'readwrite', tx => {
                    tx.put('sessions', {
                        sessionId: partialSessionId,
                        name: 'Partial Personal',
                        createdAt: 1,
                        updatedAt: 1,
                        lastActiveLogicalId: null,
                        lastBoundWindowId: null,
                        logicalTabCount: 1,
                        rootItemCount: 1,
                        revision: 1
                    });
                    tx.put('nodes', {
                        logicalId: partialLogicalId,
                        sessionId: partialSessionId,
                        kind: 'tab',
                        containerId: partialSessionId,
                        label: 1048576,
                        revision: 1,
                        url: 'https://partial.example/',
                        title: 'Partial tab'
                    });
                    tx.put('shadowContainers', {
                        containerId: partialSessionId,
                        bookmarkContainerId: seeded.personal.id,
                        baseOrderHash: null,
                        status: 'ok',
                        updatedAt: 1
                    });
                    tx.put('shadowLinks', {
                        bookmarkId: seeded.personalTab.id,
                        logicalId: partialLogicalId,
                        kind: 'tab',
                        baseTitle: 'Partial tab',
                        baseUrl: 'https://partial.example/',
                        baseParentBookmarkId: seeded.personal.id,
                        lastExportedRevision: 0,
                        updatedAt: 1
                    });
                });
                throw new Error('injected interruption mid-second-session');
            }
            return harness.importer.importInitialFromBookmarks(args);
        }
    };

    await assert.rejects(
        () => runLegacyMigration({ repository: harness.repo, chrome: harness.chrome, importer: faultImporter, logger: harness.logger }),
        /injected interruption mid-second-session/
    );

    // Session 1 checkpoint survives; session 2 partial rows and shadow mappings were cleaned deterministically.
    const checkpointAfterFailure = harness.storage.data['legacyMigration.v1'];
    assert.equal(checkpointAfterFailure.done, false);
    assert.ok(checkpointAfterFailure.sessionMap[seeded.work.id]);
    assert.equal(Object.prototype.hasOwnProperty.call(checkpointAfterFailure.sessionMap, seeded.personal.id), false);
    assert.equal(checkpointAfterFailure.completedLegacyFolderIds.includes(seeded.personal.id), false);
    assert.deepEqual(checkpointAfterFailure.completedLegacyFolderIds, [seeded.work.id]);

    const sessionsAfterFailure = await harness.repo.listSessions();
    assert.equal(sessionsAfterFailure.length, 1, 'only session 1 remains after partial session cleanup');
    assert.equal(sessionsAfterFailure[0].sessionId, checkpointAfterFailure.sessionMap[seeded.work.id]);
    assert.equal(await harness.repo.getSession(partialSessionId), null);
    assert.equal(await harness.driver.read('shadowContainers', partialSessionId), undefined);
    assert.ok(!(await harness.driver.getByIndex('shadowLinks', 'byLogicalId', partialLogicalId)));
    const nodesAfterFailure = await harness.driver.readAll('nodes');
    assert.equal(nodesAfterFailure.some(node => node.title === 'Partial tab'), false);

    // Retry resumes: session 1 is reused from the checkpoint, session 2 imports once, no duplicates remain.
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: faultImporter,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 2);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(result.warnings, []);

    const windowMap = harness.storage.data.windowToSession;
    assert.equal(windowMap['101'], checkpointAfterFailure.sessionMap[seeded.work.id]);
    assert.notEqual(windowMap['102'], windowMap['101']);
    assert.ok(await harness.repo.getSession(windowMap['102']));

    const finalSessions = await harness.repo.listSessions();
    assert.equal(finalSessions.length, 2);
    const finalNodes = await harness.driver.readAll('nodes');
    assert.equal(finalNodes.filter(node => node.sessionId === windowMap['101']).length, 3);
    assert.equal(finalNodes.filter(node => node.sessionId === windowMap['102']).length, 1);
    assert.equal(finalNodes.some(node => node.title === 'Partial tab'), false);
    assert.deepEqual(harness.storage.data['legacyMigration.v1'], {
        completedLegacyFolderIds: [seeded.work.id, seeded.personal.id],
        done: true,
        sessionMap: { [seeded.work.id]: windowMap['101'], [seeded.personal.id]: windowMap['102'] },
        bookmarkRootScanDone: true
    });
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('done:true fast path and fresh storage return ran:false with zero bookmark or importer calls', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: { windowToSession: { '101': seeded.work.id } } });
    await runLegacyMigration({ repository: harness.repo, chrome: harness.chrome, importer: harness.importer, logger: harness.logger });
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);

    const forbiddenCalls = [];
    const explodingImporter = {
        discoverRoot: async () => { forbiddenCalls.push('discoverRoot'); throw new Error('importer must not be called'); },
        importInitialFromBookmarks: async () => { forbiddenCalls.push('importInitialFromBookmarks'); throw new Error('importer must not be called'); }
    };
    harness.instrumentation.calls.length = 0;
    const secondRun = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: explodingImporter,
        logger: harness.logger
    });
    assert.deepEqual(secondRun, {
        ran: false,
        migratedBindings: 0,
        migratedSessions: 0,
        migratedWorkspaces: 0,
        migratedMruVisits: 0,
        warnings: []
    });
    assert.deepEqual(forbiddenCalls, []);
    assert.equal(harness.instrumentation.calls.length, 0, 'no chrome.bookmarks calls on done fast path');

    // Fresh profile: absent legacyMigration.v1 and empty storage still returns ran:false without touching bookmarks.
    const fresh = await createHarness({ simulator: new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 }) });
    fresh.instrumentation.calls.length = 0;
    const freshResult = await runLegacyMigration({
        repository: fresh.repo,
        chrome: fresh.chrome,
        importer: explodingImporter,
        logger: fresh.logger
    });
    assert.equal(freshResult.ran, false);
    assert.equal(freshResult.migratedBindings, 0);
    assert.equal(freshResult.migratedSessions, 0);
    assert.deepEqual(freshResult.warnings, []);
    assert.equal(fresh.instrumentation.calls.length, 0);
    assert.deepEqual(forbiddenCalls, []);
});

test('already-migrated UUID window bindings remain untouched while legacy folders migrate', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const existingReceipt = await harness.repo.createSession({ name: 'Already UUID' });
    await existingReceipt.materialized;
    const existingSessionId = existingReceipt.value.sessionId;
    harness.storage.data.windowToSession = { '101': existingSessionId, '102': seeded.work.id };
    let importCalls = 0;
    const spyImporter = {
        discoverRoot: args => harness.importer.discoverRoot(args),
        importInitialFromBookmarks: args => { importCalls += 1; return harness.importer.importInitialFromBookmarks(args); }
    };
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedSessions, 1);
    assert.equal(result.warnings.length, 0);
    assert.equal(importCalls, 1);
    assert.equal(harness.storage.data.windowToSession['101'], existingSessionId);
    const migratedWorkSessionId = harness.storage.data.windowToSession['102'];
    assert.notEqual(migratedWorkSessionId, seeded.work.id);
    assert.ok(await harness.repo.getSession(migratedWorkSessionId));
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.storage.data['legacyMigration.v1'].completedLegacyFolderIds.includes(seeded.work.id), true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('stale legacy bookmark folder produces a warning, unbinds safely, and lets valid folders migrate', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': '99999', '102': seeded.work.id } }
    });

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });

    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedSessions, 2);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /99999/);
    assert.equal(harness.logs.some(line => line.includes('99999')), true);

    const windowMap = harness.storage.data.windowToSession;
    assert.equal(Object.prototype.hasOwnProperty.call(windowMap, '101'), false, 'stale binding is removed');
    assert.ok(await harness.repo.getSession(windowMap['102']));
    assert.equal((await harness.repo.listSessions()).length, 2);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('workspaceHistory, favoriteWorkspaces, and lastKnownWorkspace session IDs are migrated or stale entries dropped', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const existingReceipt = await harness.repo.createSession({ name: 'Existing' });
    await existingReceipt.materialized;
    const existingSessionId = existingReceipt.value.sessionId;
    const initialStorage = {
        windowToSession: { '101': seeded.work.id },
        workspaceHistory: [
            {
                id: 'ws1',
                timestamp: 1,
                sessions: [{ sessionId: seeded.work.id, windowId: 101 }, { sessionId: existingSessionId, windowId: 102 }],
                windowCount: 2,
                sessionCount: 2,
                geometry: { width: 1200, height: 800 }
            },
            {
                id: 'ws2',
                timestamp: 2,
                sessions: [{ sessionId: '99999', windowId: 103 }, { sessionId: Number(seeded.work.id), windowId: 104 }],
                windowCount: 2,
                sessionCount: 2
            },
            {
                id: 'ws3',
                timestamp: 3,
                sessions: [{ sessionId: existingSessionId, windowId: 105 }],
                windowCount: 1,
                sessionCount: 1
            }
        ],
        favoriteWorkspaces: [
            {
                id: 'fav1',
                name: 'Daily',
                timestamp: 4,
                sessions: [{ sessionId: seeded.work.id, windowId: 201 }],
                windowCount: 1,
                sessionCount: 1
            }
        ],
        lastKnownWorkspace: {
            id: 'last',
            timestamp: 5,
            sessions: [{ sessionId: seeded.work.id, windowId: 301 }, { sessionId: '99999', windowId: 302 }],
            windowCount: 2,
            sessionCount: 2,
            isTrivial: false
        }
    };
    harness.storage.data = structuredClone(initialStorage);

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });

    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedSessions, 2);
    // Changed records: workspaceHistory[0], workspaceHistory[1], favoriteWorkspaces[0], lastKnownWorkspace => 4.
    assert.equal(result.migratedWorkspaces, 4);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /99999/);

    const windowMap = harness.storage.data.windowToSession;
    const workSessionId = windowMap['101'];
    assert.ok(await harness.repo.getSession(workSessionId));

    const history = harness.storage.data.workspaceHistory;
    assert.equal(history[0].sessions[0].sessionId, workSessionId);
    assert.equal(history[0].sessions[1].sessionId, existingSessionId);
    assert.deepEqual(history[0].geometry, { width: 1200, height: 800 });
    assert.equal(history[0].windowCount, 2);

    assert.equal(history[1].sessions.length, 1);
    assert.equal(history[1].sessions[0].sessionId, workSessionId);
    assert.equal(history[1].sessions[0].windowId, 104);
    assert.equal(history[1].windowCount, 1);
    assert.equal(history[1].sessionCount, 1);

    assert.deepEqual(history[2], initialStorage.workspaceHistory[2]);
    const favorite = harness.storage.data.favoriteWorkspaces[0];
    assert.equal(favorite.name, 'Daily');
    assert.equal(favorite.sessions[0].sessionId, workSessionId);
    const lastKnown = harness.storage.data.lastKnownWorkspace;
    assert.equal(lastKnown.isTrivial, false);
    assert.equal(lastKnown.sessions.length, 1);
    assert.equal(lastKnown.sessions[0].sessionId, workSessionId);
    assert.equal(lastKnown.sessions[0].windowId, 301);
    assert.equal(lastKnown.windowCount, 1);
    assert.equal(lastKnown.sessionCount, 1);

    const allSessionRefs = [
        ...history.flatMap(snapshot => snapshot.sessions.map(session => session.sessionId)),
        ...harness.storage.data.favoriteWorkspaces.flatMap(snapshot => snapshot.sessions.map(session => session.sessionId)),
        ...lastKnown.sessions.map(session => session.sessionId)
    ];
    for (const sessionId of allSessionRefs) {
        assert.ok(await harness.repo.getSession(sessionId), `workspace session ${sessionId} must resolve via repository`);
    }
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('SessionService integration persists migrated bindings through bindWindowToSession and updates in-memory workspace state', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: {
            windowToSession: { '101': seeded.work.id },
            workspaceHistory: [{
                id: 'ws1',
                timestamp: 1,
                sessions: [{ sessionId: seeded.work.id, windowId: 101 }],
                windowCount: 1,
                sessionCount: 1
            }],
            favoriteWorkspaces: [],
            lastKnownWorkspace: null
        }
    });
    const sessionService = new SessionService({
        chrome: { storage: { local: harness.storage } },
        repository: harness.repo,
        storage: harness.storage,
        createUuid: createUuidFactory('40000000-0000-4000-8000-svc')
    });
    await sessionService.init();

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        sessionService,
        logger: harness.logger
    });

    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedWorkspaces, 1);
    const migratedSessionId = sessionService.getWindowSession(101);
    assert.ok(migratedSessionId);
    assert.notEqual(migratedSessionId, seeded.work.id);
    assert.equal(harness.storage.data.windowToSession['101'], migratedSessionId);
    const session = await harness.repo.getSession(migratedSessionId);
    assert.equal(session.lastBoundWindowId, 101, 'bindWindowToSession records durable binding metadata');
    assert.equal(sessionService.workspaceHistory[0].sessions[0].sessionId, migratedSessionId);
    assert.equal(harness.storage.data.workspaceHistory[0].sessions[0].sessionId, migratedSessionId);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('missing importer leaves legacy bindings untouched with a warning and a retry completes migration', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id } }
    });

    const first = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: null,
        logger: harness.logger
    });
    assert.equal(first.ran, true);
    assert.equal(first.migratedBindings, 0);
    assert.equal(first.migratedSessions, 0);
    assert.equal(first.warnings.length, 1);
    assert.match(first.warnings[0], /no bookmark importer/i);
    assert.equal(harness.storage.data.windowToSession['101'], seeded.work.id);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, false);
    assert.equal(harness.instrumentation.calls.length, 0);

    const second = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(second.ran, true);
    assert.equal(second.migratedBindings, 1);
    assert.equal(second.migratedSessions, 2);
    assert.notEqual(harness.storage.data.windowToSession['101'], seeded.work.id);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('imports every saved bookmark session folder under a legacy Other Bookmarks root, including unreferenced sessions', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const root = await simulator.create({ parentId: '2', title: 'InfiniTabs Sessions' });
    const work = await simulator.create({ parentId: root.id, title: 'Work Session' });
    await simulator.create({ parentId: work.id, title: 'Work tab', url: 'https://work.example/' });
    const personal = await simulator.create({ parentId: root.id, title: 'Personal' });
    await simulator.create({ parentId: personal.id, title: 'Personal tab', url: 'https://personal.example/' });
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': work.id } }
    });
    harness.instrumentation.calls.length = 0;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 1);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(result.warnings, []);
    const sessions = await harness.repo.listSessions();
    assert.deepEqual(sessions.map(session => session.name).sort(), ['Personal', 'Work Session']);
    const workSession = sessions.find(session => session.name === 'Work Session');
    const personalSession = sessions.find(session => session.name === 'Personal');
    assert.equal(harness.storage.data.windowToSession['101'], workSession.sessionId);
    assert.ok(await harness.repo.getSession(personalSession.sessionId));
    const personalNodes = await harness.driver.getAllByIndex('nodes', 'bySessionId', personalSession.sessionId);
    assert.equal(personalNodes.some(node => node.url === 'https://personal.example/'), true);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.storage.data['legacyMigration.v1'].bookmarkRootScanDone, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('one-time recovery scan imports previously skipped bookmark sessions for an existing v1 checkpoint and then stays zero-read', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const root = await simulator.create({ parentId: '2', title: 'InfiniTabs Sessions' });
    const work = await simulator.create({ parentId: root.id, title: 'Work' });
    await simulator.create({ parentId: work.id, title: 'Work tab', url: 'https://work-recovery.example/' });
    const personal = await simulator.create({ parentId: root.id, title: 'Personal' });
    await simulator.create({ parentId: personal.id, title: 'Personal tab', url: 'https://personal-recovery.example/' });
    const harness = await createHarness({ simulator, storageData: {} });
    const existing = await harness.repo.createSession({ name: 'Work' });
    await existing.materialized;
    const workSessionId = existing.value.sessionId;
    harness.storage.data.windowToSession = { '101': workSessionId };
    harness.storage.data['legacyMigration.v1'] = {
        completedLegacyFolderIds: [work.id],
        done: true,
        sessionMap: { [work.id]: workSessionId }
    };
    harness.instrumentation.calls.length = 0;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedBindings, 0);
    assert.equal(result.migratedSessions, 2);
    const sessions = await harness.repo.listSessions();
    assert.deepEqual(sessions.map(session => session.name).sort(), ['Personal', 'Work']);
    const personalSession = sessions.find(session => session.name === 'Personal');
    const personalNodes = await harness.driver.getAllByIndex('nodes', 'bySessionId', personalSession.sessionId);
    assert.equal(personalNodes.some(node => node.url === 'https://personal-recovery.example/'), true);
    assert.equal(harness.storage.data.windowToSession['101'], workSessionId);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.storage.data['legacyMigration.v1'].bookmarkRootScanDone, true);
    assert.equal(harness.instrumentation.writes().length, 0);

    const forbiddenCalls = [];
    const explodingImporter = {
        discoverRoot: async () => { forbiddenCalls.push('discoverRoot'); throw new Error('completed migration must not rescan bookmarks'); },
        importInitialFromBookmarks: async () => { forbiddenCalls.push('importInitialFromBookmarks'); throw new Error('completed migration must not import again'); }
    };
    harness.instrumentation.calls.length = 0;
    const second = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: explodingImporter,
        logger: harness.logger
    });
    assert.equal(second.ran, false);
    assert.deepEqual(forbiddenCalls, []);
    assert.equal(harness.instrumentation.calls.length, 0);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('background migration reads each session folder subtree once, bounds shadow reads, validates each plan once, and reports progress', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });

    const importCalls = [];
    const originalImport = harness.repo.importBookmarkPlan.bind(harness.repo);
    harness.repo.importBookmarkPlan = async (plan, options) => {
        importCalls.push({ plan, options });
        return originalImport(plan, options);
    };
    const readAllCounts = {};
    const originalReadAll = harness.driver.readAll.bind(harness.driver);
    harness.driver.readAll = async storeName => {
        readAllCounts[storeName] = (readAllCounts[storeName] || 0) + 1;
        return originalReadAll(storeName);
    };

    const progress = [];
    let yields = 0;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger,
        onProgress: snapshot => progress.push(structuredClone(snapshot)),
        yieldToEventLoop: async () => {
            yields += 1;
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    });

    assert.equal(result.ran, true);
    assert.equal(result.migratedSessions, 2);
    assert.equal(result.migratedBindings, 2);
    assert.equal(result.migratedMruVisits, 0);

    const subtreeCalls = harness.instrumentation.calls.filter(call => call.method === 'getSubTree');
    assert.equal(subtreeCalls.length, 2, 'each saved session folder subtree is read once');
    assert.deepEqual(
        subtreeCalls.map(call => String(call.args[0])).sort(),
        [seeded.personal.id, seeded.work.id].sort()
    );
    assert.equal(subtreeCalls.some(call => String(call.args[0]) === seeded.root.id), false, 'no whole-root subtree scan');
    assert.equal(harness.instrumentation.writes().length, 0);

    assert.equal(readAllCounts.shadowContainers ?? 0, 1, 'shadowContainers is read once for the migration batch, not once per folder');
    assert.equal(readAllCounts.shadowLinks ?? 0, 1, 'shadowLinks is read once for the migration batch, not once per folder');

    assert.equal(importCalls.length, 2);
    assert.ok(importCalls.every(call => call.options?.validated === true), 'the importer marks the plan it already built and validated');
    assert.ok(importCalls.every(call => call.plan?.sessionPlan?.sessionId && Array.isArray(call.plan.tabNodes)));
    await assert.rejects(
        () => harness.repo.importBookmarkPlan({ sessionPlan: {}, groupNodes: [], tabNodes: [], links: [] }),
        error => error?.code === 'INVALID_BOOKMARK_IMPORT_PLAN',
        'public importBookmarkPlan calls still validate untrusted plans'
    );

    assert.ok(yields >= 2, `migration must yield between folders; observed ${yields}`);

    const allowedKeys = ['completedFolders', 'currentFolderTitle', 'error', 'migratedSessions', 'phase', 'totalFolders'];
    assert.ok(progress.length >= 4, `expected checking/importing/done progress, got ${progress.length}`);
    for (const snapshot of progress) {
        assert.deepEqual(Object.keys(snapshot).sort(), allowedKeys, 'progress payload stays bounded');
        assert.ok(['checking', 'importing', 'done'].includes(snapshot.phase));
        assert.equal(snapshot.error, null);
    }
    const checking = progress.find(snapshot => snapshot.phase === 'checking');
    assert.ok(checking, 'discovery emits a checking phase');
    assert.equal(checking.totalFolders, 0);
    const importing = progress.filter(snapshot => snapshot.phase === 'importing');
    assert.ok(importing.length >= 3, `expected determinate importing progress, got ${JSON.stringify(progress)}`);
    assert.ok(importing.every(snapshot => snapshot.totalFolders === 2));
    assert.deepEqual([...new Set(importing.map(snapshot => snapshot.completedFolders))], [0, 1, 2]);
    assert.ok(importing.some(snapshot => typeof snapshot.currentFolderTitle === 'string'
        && ['Work Session', 'Personal'].includes(snapshot.currentFolderTitle)), 'current folder title is reported when known');
    const done = progress.at(-1);
    assert.equal(done.phase, 'done');
    assert.equal(done.completedFolders, 2);
    assert.equal(done.totalFolders, 2);
    assert.equal(done.migratedSessions, 2);
    assert.equal(done.currentFolderTitle, null);
});

test('pendingImport checkpoint is persisted before the first domain write and cleared after success', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });
    const observed = [];
    const originalImport = harness.repo.importBookmarkPlan.bind(harness.repo);
    harness.repo.importBookmarkPlan = async (plan, options) => {
        const pendingImport = structuredClone(
            harness.storage.data['legacyMigration.v1.pendingImport']
            ?? harness.storage.data['legacyMigration.v1']?.pendingImport
        );
        const sessionInStore = await harness.driver.read('sessions', plan.sessionPlan.sessionId);
        observed.push({
            planSessionId: plan.sessionPlan.sessionId,
            bookmarkContainerId: plan.sessionPlan.bookmarkContainerId,
            pendingImport,
            sessionInStore
        });
        return originalImport(plan, options);
    };

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger,
        createUuid: createUuidFactory('60000000-0000-4000-8000-pending')
    });
    assert.equal(result.ran, true);
    assert.equal(observed.length, 2);
    for (const entry of observed) {
        const pending = entry.pendingImport;
        assert.ok(pending, 'pendingImport must be durable before domain writes start');
        assert.equal(pending.legacyFolderId, entry.bookmarkContainerId);
        assert.equal(pending.bookmarkFolderId, entry.bookmarkContainerId);
        assert.equal(pending.sessionId, entry.planSessionId, 'the domain import reuses the checkpointed pending session id');
        assert.equal(typeof pending.startedAt, 'number');
        assert.equal(entry.sessionInStore, undefined, 'the session row cannot be visible before importBookmarkPlan writes it');
    }
    const aggregateCheckpointWrites = harness.storage.setCalls.filter(call => Object.prototype.hasOwnProperty.call(call, 'legacyMigration.v1'));
    assert.equal(aggregateCheckpointWrites.length, 1, 'per-folder pendingImport pointers do not rewrite the growing aggregate checkpoint');
    const finalCheckpoint = harness.storage.data['legacyMigration.v1'];
    assert.equal(finalCheckpoint.done, true);
    assert.equal(finalCheckpoint.bookmarkRootScanDone, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false, 'successful completion clears the pendingImport pointer');
    assert.equal('pendingImport' in finalCheckpoint, false, 'aggregate checkpoint never embeds the pending pointer');
    assert.deepEqual(Object.keys(finalCheckpoint).sort(), ['bookmarkRootScanDone', 'completedLegacyFolderIds', 'done', 'sessionMap']);
});

test('scoped failure cleanup deletes only the pending import session and preserves concurrent live sessions', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });

    let liveSessionId = null;
    let liveLogicalId = null;
    let pendingSessionId = null;
    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    if (Array.isArray(args.sessionFolderIds) && args.sessionFolderIds[0] === seeded.personal.id && liveSessionId === null) {
                        // A live window action commits concurrently while background import is between folders.
                        const live = await harness.repo.createSession({ name: 'Live Window Session' });
                        await live.materialized;
                        liveSessionId = live.value.sessionId;
                        const liveTab = await harness.repo.createTab({
                            sessionId: liveSessionId,
                            containerId: liveSessionId,
                            url: 'https://live-window.example/',
                            title: 'Live Window Tab'
                        });
                        await liveTab.materialized;
                        liveLogicalId = liveTab.value.logicalId;
                        const pendingImport = harness.storage.data['legacyMigration.v1.pendingImport']
                            ?? harness.storage.data['legacyMigration.v1']?.pendingImport;
                        pendingSessionId = pendingImport?.sessionId;
                        assert.ok(pendingSessionId, 'second folder has a pending import before domain writes');
                        assert.equal(pendingImport.legacyFolderId, seeded.personal.id);
                        // Simulate a partial domain/shadow write under the pending session id before failure.
                        await harness.driver.runTransaction(['nodes', 'shadowContainers', 'shadowLinks', 'exportOutbox'], 'readwrite', tx => {
                            tx.put('nodes', {
                                logicalId: 'partial-pending-logical',
                                sessionId: pendingSessionId,
                                kind: 'tab',
                                containerId: pendingSessionId,
                                label: 1048576,
                                revision: 0,
                                url: 'https://partial-pending.example/',
                                title: 'Partial Pending Tab'
                            });
                            tx.put('shadowContainers', {
                                containerId: pendingSessionId,
                                bookmarkContainerId: seeded.personal.id,
                                baseOrderHash: null,
                                status: 'ok',
                                updatedAt: 1
                            });
                            tx.put('shadowLinks', {
                                bookmarkId: 'partial-bookmark',
                                logicalId: 'partial-pending-logical',
                                kind: 'tab',
                                baseTitle: 'Partial Pending Tab',
                                baseUrl: 'https://partial-pending.example/',
                                baseParentBookmarkId: seeded.personal.id,
                                lastExportedRevision: 0,
                                updatedAt: 1
                            });
                            tx.put('exportOutbox', { logicalId: 'partial-pending-logical', operation: 'upsert', seq: 1, revision: 0 });
                        });
                        throw new Error('simulated folder import failure');
                    }
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });

    await assert.rejects(
        () => runLegacyMigration({ repository: harness.repo, chrome: harness.chrome, importer: spyImporter, logger: harness.logger }),
        /simulated folder import failure/
    );

    assert.ok(liveSessionId);
    const liveSession = await harness.repo.getSession(liveSessionId);
    assert.ok(liveSession, 'concurrently created live session must survive migration failure cleanup');
    assert.equal(liveSession.name, 'Live Window Session');
    const liveNodes = await harness.driver.getAllByIndex('nodes', 'bySessionId', liveSessionId);
    assert.ok(liveNodes.some(node => node.logicalId === liveLogicalId && node.url === 'https://live-window.example/'));
    assert.equal(await harness.repo.getSession(pendingSessionId), null);
    assert.deepEqual(await harness.driver.getAllByIndex('nodes', 'bySessionId', pendingSessionId), []);
    assert.equal(await harness.driver.read('shadowContainers', pendingSessionId), undefined);
    assert.equal(await harness.driver.read('shadowLinks', 'partial-bookmark'), undefined);
    assert.equal(await harness.driver.read('exportOutbox', 'partial-pending-logical'), undefined);

    const failedCheckpoint = harness.storage.data['legacyMigration.v1'];
    assert.equal(failedCheckpoint.done, false);
    assert.equal('pendingImport' in failedCheckpoint, false, 'aggregate checkpoint never embeds the pending pointer');
    const failedPendingPointer = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(failedPendingPointer, 'failed folder preserves the durable active pending pointer for exact-id retry');
    assert.equal(failedPendingPointer.sessionId, pendingSessionId);
    assert.equal(failedPendingPointer.legacyFolderId, seeded.personal.id);
    assert.deepEqual(failedCheckpoint.completedLegacyFolderIds, [seeded.work.id]);
    assert.ok(failedCheckpoint.sessionMap[seeded.work.id]);

    // Retry resumes with the real importer; live session and first import remain intact, second folder imports once.
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(retry.migratedSessions, 2);
    const finalSessions = await harness.repo.listSessions();
    assert.deepEqual(finalSessions.map(session => session.name).sort(), ['Live Window Session', 'Personal', 'Work Session']);
    assert.ok(await harness.repo.getSession(liveSessionId));
    const allNodes = await harness.driver.readAll('nodes');
    assert.equal(allNodes.some(node => node.logicalId === 'partial-pending-logical'), false);
    assert.equal(allNodes.some(node => node.title === 'Live Window Tab' && node.sessionId === liveSessionId), true);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.deepEqual(harness.instrumentation.writes(), []);
});

test('mid-folder crash resume re-drives the exact pending session id, cleans hidden partial rows, and reuses a complete pending import', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const pendingId = '70000000-0000-4000-8000-000000000001';
    const harness = await createHarness({
        simulator,
        storageData: {
            windowToSession: { '101': seeded.work.id, '102': seeded.personal.id },
            'legacyMigration.v1': {
                completedLegacyFolderIds: [],
                done: false,
                sessionMap: {},
                bookmarkRootScanDone: false,
                pendingImport: {
                    legacyFolderId: seeded.work.id,
                    bookmarkFolderId: seeded.work.id,
                    sessionId: pendingId,
                    startedAt: 1234
                }
            }
        }
    });
    // Hidden partial rows from an interrupted work import: nodes exist without a session row, plus a stale folder mapping.
    await harness.driver.runTransaction(['nodes', 'shadowContainers'], 'readwrite', tx => {
        tx.put('nodes', {
            logicalId: 'partial-crash-node',
            sessionId: pendingId,
            kind: 'tab',
            containerId: pendingId,
            label: 1048576,
            revision: 0,
            url: 'https://partial-crash.example/',
            title: 'Partial Crash Tab'
        });
        tx.put('shadowContainers', {
            containerId: pendingId,
            bookmarkContainerId: seeded.work.id,
            baseOrderHash: null,
            status: 'ok',
            updatedAt: 1
        });
    });
    assert.equal(await harness.repo.getSession(pendingId), null);
    assert.deepEqual((await harness.repo.listSessions()).length, 0);

    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedSessions, 2);
    const workImport = importCalls.find(args => args.sessionFolderIds?.[0] === seeded.work.id);
    assert.ok(workImport);
    assert.equal(workImport.sessionId, pendingId, 'retry re-drives the checkpointed pending session id');
    const workSessionId = harness.storage.data.windowToSession['101'];
    assert.equal(workSessionId, pendingId);
    const allNodes = await harness.driver.readAll('nodes');
    assert.equal(allNodes.some(node => node.logicalId === 'partial-crash-node'), false);
    const workNodes = allNodes.filter(node => node.sessionId === pendingId);
    assert.equal(workNodes.length, 3, 'work directory has only the real imported nodes');
    const containersForWork = (await harness.driver.readAll('shadowContainers')).filter(container => container.bookmarkContainerId === seeded.work.id);
    assert.equal(containersForWork.length, 1);
    assert.equal(containersForWork[0].containerId, pendingId);
    assert.equal((await harness.repo.listSessions()).length, 2);
    const checkpoint = harness.storage.data['legacyMigration.v1'];
    assert.equal(checkpoint.done, true);
    assert.equal('pendingImport' in checkpoint, false);

    // Complete pending import: simulate a crash after domain/shadow writes but before the checkpoint marked completion.
    const simulator2 = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded2 = await seedBookmarkTree(simulator2);
    const harness2 = await createHarness({ simulator: simulator2, storageData: {} });
    const existing = await harness2.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded2.root.id,
        sessionFolderIds: [seeded2.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const existingPersonalId = existing[0].sessionId;
    harness2.storage.data.windowToSession = { '101': seeded2.work.id, '102': seeded2.personal.id };
    harness2.storage.data['legacyMigration.v1'] = {
        completedLegacyFolderIds: [],
        done: false,
        sessionMap: {},
        bookmarkRootScanDone: false,
        pendingImport: {
            legacyFolderId: seeded2.personal.id,
            bookmarkFolderId: seeded2.personal.id,
            sessionId: existingPersonalId,
            startedAt: 4321
        }
    };
    const reuseCalls = [];
    const reuseImporter = new Proxy(harness2.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    reuseCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const resume = await runLegacyMigration({
        repository: harness2.repo,
        chrome: harness2.chrome,
        importer: reuseImporter,
        logger: harness2.logger
    });
    assert.equal(resume.migratedSessions, 2);
    assert.deepEqual(reuseCalls.map(args => args.sessionFolderIds[0]), [seeded2.work.id], 'complete pending folder is reused without re-import');
    assert.equal(harness2.storage.data.windowToSession['102'], existingPersonalId);
    const sessions2 = await harness2.repo.listSessions();
    assert.equal(sessions2.length, 2);
    assert.equal(sessions2.filter(session => session.name === 'Personal').length, 1);
    assert.equal(harness2.storage.data['legacyMigration.v1'].done, true);
});

test('guarded storage updates preserve live window bindings and workspace edits made while background import runs', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const initialStorage = {
        windowToSession: { '101': seeded.work.id, '102': seeded.personal.id, '103': seeded.work.id, '104': seeded.work.id },
        workspaceHistory: [
            {
                id: 'ws-legacy',
                timestamp: 1,
                sessions: [{ sessionId: seeded.work.id, windowId: 101 }, { sessionId: seeded.personal.id, windowId: 102 }],
                windowCount: 2,
                sessionCount: 2,
                geometry: { width: 1200, height: 800 }
            },
            {
                id: 'ws-stale',
                timestamp: 2,
                sessions: [{ sessionId: '99999', windowId: 105 }, { sessionId: seeded.work.id, windowId: 106 }],
                windowCount: 2,
                sessionCount: 2
            }
        ],
        favoriteWorkspaces: [
            {
                id: 'fav-legacy',
                name: 'Legacy Favorite',
                timestamp: 3,
                sessions: [{ sessionId: seeded.personal.id, windowId: 201 }],
                windowCount: 1,
                sessionCount: 1
            }
        ],
        lastKnownWorkspace: {
            id: 'last-legacy',
            timestamp: 4,
            sessions: [{ sessionId: seeded.work.id, windowId: 301 }],
            windowCount: 1,
            sessionCount: 1,
            isTrivial: false
        }
    };
    const harness = await createHarness({ simulator, storageData: initialStorage });
    const sessionService = new SessionService({
        chrome: { storage: { local: harness.storage } },
        repository: harness.repo,
        storage: harness.storage,
        createUuid: createUuidFactory('40000000-0000-4000-8000-svc2')
    });
    await sessionService.init();

    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const gate = new Promise(resolve => { releaseResolve = resolve; });
    let paused = false;
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    if (!paused) {
                        paused = true;
                        enteredResolve();
                        await gate;
                    }
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });

    const migrationPromise = runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        sessionService,
        logger: harness.logger
    });
    await rejectAfter(entered, 2000, 'migration to reach first import');

    // Live bindings replace legacy entries 101/102/103 while import is in progress; 104 stays legacy.
    const freshReceiptA = await harness.repo.createSession({ name: 'Fresh A' });
    await freshReceiptA.materialized;
    const freshA = freshReceiptA.value.sessionId;
    const freshReceiptB = await harness.repo.createSession({ name: 'Fresh B' });
    await freshReceiptB.materialized;
    const freshB = freshReceiptB.value.sessionId;
    for (const windowId of [101, 102, 103]) {
        await sessionService.bindWindowToSession(windowId, windowId === 102 ? freshB : freshA, {
            syncLive: false,
            skipLiveSync: true,
            scheduleShadow: false
        });
    }
    const liveTab = await harness.repo.createTab({
        sessionId: freshA,
        containerId: freshA,
        url: 'https://live-tab.example/',
        title: 'Live Tab'
    });
    await liveTab.materialized;
    // Concurrent workspace edits: track a new live workspace and add a favorite while migration is paused.
    await sessionService.trackCurrentWorkspace();
    await sessionService.saveFavoriteWorkspace('Live Favorite');

    releaseResolve();
    const result = await rejectAfter(migrationPromise, 4000, 'background migration completion');

    assert.equal(result.migratedSessions, 2);
    const stored = harness.storage.data;
    assert.equal(stored.windowToSession['101'], freshA, 'fresh window 101 binding must not be reverted');
    assert.equal(stored.windowToSession['102'], freshB, 'fresh window 102 binding must not be reverted');
    assert.equal(stored.windowToSession['103'], freshA, 'fresh window 103 binding must not be reverted');
    assert.equal(sessionService.getWindowSession(101), freshA);
    assert.equal(sessionService.getWindowSession(102), freshB);
    assert.equal(sessionService.getWindowSession(103), freshA);
    const checkpoint = stored['legacyMigration.v1'];
    const importedWork = checkpoint.sessionMap[seeded.work.id];
    const importedPersonal = checkpoint.sessionMap[seeded.personal.id];
    assert.ok(importedWork && importedPersonal && importedWork !== importedPersonal);
    assert.notEqual(importedWork, freshA);
    assert.notEqual(importedWork, freshB);
    assert.equal(stored.windowToSession['104'], importedWork, 'untouched legacy entry 104 is rewritten to the imported session');
    assert.equal(sessionService.getWindowSession(104), importedWork);
    const importedWorkSession = await harness.repo.getSession(importedWork);
    assert.equal(importedWorkSession.lastBoundWindowId, 104);
    assert.ok(await harness.repo.getSession(freshA));
    assert.ok(await harness.repo.getSession(freshB));

    const history = stored.workspaceHistory;
    const legacySnapshot = history.find(snapshot => snapshot.id === 'ws-legacy');
    assert.ok(legacySnapshot, 'original workspace snapshot is preserved');
    assert.deepEqual(legacySnapshot.sessions, [
        { sessionId: importedWork, windowId: 101 },
        { sessionId: importedPersonal, windowId: 102 }
    ]);
    assert.deepEqual(legacySnapshot.geometry, { width: 1200, height: 800 });
    const staleSnapshot = history.find(snapshot => snapshot.id === 'ws-stale');
    assert.ok(staleSnapshot);
    assert.equal(staleSnapshot.sessions.length, 1);
    assert.equal(staleSnapshot.sessions[0].sessionId, importedWork);
    assert.equal(staleSnapshot.sessions[0].windowId, 106);
    const newHistorySnapshot = history.find(snapshot => snapshot.id !== 'ws-legacy' && snapshot.id !== 'ws-stale');
    assert.ok(newHistorySnapshot, 'concurrently tracked workspace snapshot must survive guarded migration');
    assert.ok(newHistorySnapshot.sessions.some(entry => entry.sessionId === freshA && entry.windowId === 101));
    assert.ok(newHistorySnapshot.sessions.some(entry => entry.sessionId === freshB && entry.windowId === 102));
    assert.ok(newHistorySnapshot.sessions.some(entry => entry.sessionId === freshA && entry.windowId === 103));

    const favorites = stored.favoriteWorkspaces;
    assert.equal(favorites.length, 2);
    assert.equal(favorites[0].name, 'Live Favorite', 'concurrently saved favorite remains first');
    assert.ok(favorites[0].sessions.some(entry => entry.sessionId === freshA || entry.sessionId === freshB));
    const legacyFavorite = favorites.find(favorite => favorite.id === 'fav-legacy');
    assert.equal(legacyFavorite.sessions[0].sessionId, importedPersonal);

    const lastKnown = stored.lastKnownWorkspace;
    assert.notEqual(lastKnown.id, 'last-legacy', 'concurrently tracked lastKnownWorkspace is not replaced by the migrated stale snapshot');
    assert.ok(lastKnown.sessions.some(entry => entry.sessionId === freshA && entry.windowId === 101));
    assert.ok(lastKnown.sessions.some(entry => entry.sessionId === importedWork && entry.windowId === 104));
    assert.equal(sessionService.workspaceHistory.length, history.length);
    assert.equal(sessionService.favoriteWorkspaces.length, 2);
    assert.deepEqual(sessionService.lastKnownWorkspace, lastKnown);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('guarded migration apply storage failure rejects without marking done and retry completes without duplicates', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const initialStorage = {
        windowToSession: { '101': seeded.work.id },
        workspaceHistory: [{
            id: 'ws-fail',
            timestamp: 1,
            sessions: [{ sessionId: seeded.work.id, windowId: 101 }],
            windowCount: 1,
            sessionCount: 1
        }],
        favoriteWorkspaces: [],
        lastKnownWorkspace: {
            id: 'last-fail',
            timestamp: 2,
            sessions: [{ sessionId: seeded.work.id, windowId: 101 }],
            windowCount: 1,
            sessionCount: 1,
            isTrivial: false
        }
    };
    const harness = await createHarness({ simulator, storageData: initialStorage });
    const sessionService = new SessionService({
        chrome: { storage: { local: harness.storage } },
        repository: harness.repo,
        storage: harness.storage,
        createUuid: createUuidFactory('41000000-0000-4000-8000-fail')
    });
    await sessionService.init();

    const originalSet = harness.storage.set.bind(harness.storage);
    let failApplyOnce = true;
    harness.storage.set = async items => {
        const migratingWindowMap = items?.windowToSession
            && Object.values(items.windowToSession).some(value => value !== seeded.work.id && value !== seeded.personal.id);
        if (failApplyOnce && migratingWindowMap) {
            failApplyOnce = false;
            throw new Error('injected apply storage failure');
        }
        return originalSet(items);
    };

    await assert.rejects(
        () => runLegacyMigration({
            repository: harness.repo,
            chrome: harness.chrome,
            importer: harness.importer,
            sessionService,
            logger: harness.logger
        }),
        /injected apply storage failure/
    );
    assert.equal(harness.storage.data.windowToSession['101'], seeded.work.id, 'failed apply leaves raw legacy binding in storage');
    assert.equal(harness.storage.data.workspaceHistory[0].sessions[0].sessionId, seeded.work.id);
    assert.equal(harness.storage.data.lastKnownWorkspace.sessions[0].sessionId, seeded.work.id);
    assert.deepEqual(sessionService.windowToSession, { '101': seeded.work.id }, 'failed apply leaves in-memory bindings at the last committed state');
    assert.equal(sessionService.workspaceHistory[0].sessions[0].sessionId, seeded.work.id);
    assert.equal(sessionService.lastKnownWorkspace.sessions[0].sessionId, seeded.work.id);
    const checkpointAfterFailure = harness.storage.data['legacyMigration.v1'] ?? null;
    assert.equal(checkpointAfterFailure?.done ?? false, false, 'completion checkpoint is not persisted after a failed apply');
    assert.equal(checkpointAfterFailure?.bookmarkRootScanDone ?? false, false);

    harness.storage.set = originalSet;
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        sessionService,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(retry.migratedSessions, 2);
    const migratedWork = harness.storage.data.windowToSession['101'];
    assert.notEqual(migratedWork, seeded.work.id);
    assert.ok(await harness.repo.getSession(migratedWork));
    assert.equal(harness.storage.data.lastKnownWorkspace.sessions[0].sessionId, migratedWork);
    assert.equal(sessionService.getWindowSession(101), migratedWork);
    assert.deepEqual((await harness.repo.listSessions()).map(session => session.name).sort(), ['Personal', 'Work Session']);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('explicit restore of a not-yet-reached legacy folder between migration folders is reused without duplicate sessions', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });
    const restoreTarget = await harness.repo.createSession({ name: 'Restore Target' });
    await restoreTarget.materialized;
    const targetSessionId = restoreTarget.value.sessionId;
    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    let restoredBetweenFolders = false;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger,
        yieldToEventLoop: async () => {
            if (!restoredBetweenFolders && importCalls.length === 1) {
                restoredBetweenFolders = true;
                await harness.importer.restoreSession({
                    sessionId: targetSessionId,
                    bookmarkFolderId: seeded.personal.id,
                    confirmed: true
                });
            }
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    });

    assert.equal(restoredBetweenFolders, true, 'test restored Personal after Work finished and before Personal was resolved');
    assert.equal(result.ran, true);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(
        importCalls.map(args => args.sessionFolderIds[0]),
        [seeded.work.id],
        'Personal was already restored, so migration must reuse the restored binding without a second import'
    );
    assert.equal(harness.storage.data.windowToSession['102'], targetSessionId, 'legacy Personal reference maps to the restored session');
    const workSessionId = harness.storage.data.windowToSession['101'];
    assert.ok(workSessionId && workSessionId !== targetSessionId);
    const sessions = await harness.repo.listSessions();
    assert.equal(sessions.length, 2, 'no duplicate session is created for the concurrently restored folder');
    assert.equal(sessions.filter(session => session.name === 'Personal').length, 1);
    assert.equal(sessions.filter(session => session.name === 'Work Session').length, 1);
    const personalNodes = await harness.driver.getAllByIndex('nodes', 'bySessionId', targetSessionId);
    assert.equal(personalNodes.length, 1);
    assert.equal(personalNodes[0].url, 'https://news.example/');
    const personalContainers = (await harness.driver.readAll('shadowContainers'))
        .filter(container => container.bookmarkContainerId === seeded.personal.id);
    assert.equal(personalContainers.length, 1);
    assert.equal(personalContainers[0].containerId, targetSessionId);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('direct raw store admin writer between migration folders invalidates the shared shadow index without duplicate sessions', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });
    const targetSessionId = await createExistingSession(harness.repo, 'Direct Admin Restore Target');
    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    let wroteAdminMapping = false;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger,
        yieldToEventLoop: async () => {
            if (!wroteAdminMapping && importCalls.length === 1) {
                wroteAdminMapping = true;
                await harness.driver.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    tx.put('shadowContainers', {
                        containerId: targetSessionId,
                        bookmarkContainerId: seeded.personal.id,
                        baseOrderHash: null,
                        status: 'ok',
                        updatedAt: 2
                    });
                });
            }
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    });
    assert.equal(wroteAdminMapping, true);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(importCalls.map(args => args.sessionFolderIds[0]), [seeded.work.id]);
    assert.equal(harness.storage.data.windowToSession['102'], targetSessionId);
    const sessions = await harness.repo.listSessions();
    assert.equal(sessions.length, 2, 'direct admin mapping is reused without creating a second folder session');
    assert.ok(sessions.some(session => session.sessionId === targetSessionId));
    assert.equal(sessions.filter(session => session.name === 'Personal').length, 0, 'no duplicate folder import session is created');
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('raw admin mapping write committed during an in-flight folder import leaves the shared index stale for refresh and reuse', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': seeded.work.id, '102': seeded.personal.id } }
    });
    const targetSessionId = await createExistingSession(harness.repo, 'In-flight Admin Target');
    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const originalImportBookmarkPlan = harness.repo.importBookmarkPlan.bind(harness.repo);
    let wroteAdminDuringImport = false;
    harness.repo.importBookmarkPlan = async (plan, options) => {
        const result = await originalImportBookmarkPlan(plan, options);
        if (!wroteAdminDuringImport && plan.sessionPlan.bookmarkContainerId === seeded.work.id) {
            wroteAdminDuringImport = true;
            // Commit an external admin mapping while the shared importer operation is still in flight before its end-token alignment.
            await harness.driver.runTransaction(['shadowContainers'], 'readwrite', tx => {
                tx.put('shadowContainers', {
                    containerId: targetSessionId,
                    bookmarkContainerId: seeded.personal.id,
                    baseOrderHash: null,
                    status: 'ok',
                    updatedAt: 2
                });
            });
        }
        return result;
    };

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });

    assert.equal(wroteAdminDuringImport, true);
    assert.equal(result.ran, true);
    assert.equal(result.migratedSessions, 2);
    assert.deepEqual(
        importCalls.map(args => args.sessionFolderIds[0]),
        [seeded.work.id],
        'the folder already bound by the in-flight admin write is reused instead of imported again'
    );
    assert.equal(harness.storage.data.windowToSession['102'], targetSessionId);
    const sessions = await harness.repo.listSessions();
    assert.equal(sessions.length, 2, 'no duplicate session is created for the in-flight admin binding');
    assert.ok(sessions.some(session => session.sessionId === targetSessionId));
    assert.equal(sessions.filter(session => session.name === 'Personal').length, 0);
    const personalContainers = (await harness.driver.readAll('shadowContainers'))
        .filter(container => container.bookmarkContainerId === seeded.personal.id);
    assert.equal(personalContainers.length, 1);
    assert.equal(personalContainers[0].containerId, targetSessionId);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('cancellation before pending recovery promotes a complete pending import instead of deleting it', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const mappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const completeSessionId = mappings[0].sessionId;
    harness.storage.data.windowToSession = { '101': seeded.work.id, '102': seeded.personal.id };
    harness.storage.data['legacyMigration.v1.pendingImport'] = {
        legacyFolderId: seeded.personal.id,
        bookmarkFolderId: seeded.personal.id,
        sessionId: completeSessionId,
        startedAt: 4321
    };
    let cleanupCalls = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };

    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger,
        shouldContinue: async () => false
    });

    assert.equal(result.paused, true);
    assert.equal(cleanupCalls, 0, 'a complete pending import must never be deleted before completeness checking');
    assert.ok(await harness.repo.getSession(completeSessionId), 'complete pending session is preserved');
    const stored = harness.storage.data;
    assert.equal(Boolean(stored['legacyMigration.v1.pendingImport']), false, 'promoted pending folder clears its pointer');
    assert.equal(stored['legacyMigration.v1'].sessionMap[seeded.personal.id], completeSessionId);
    assert.equal(stored['legacyMigration.v1'].completedLegacyFolderIds.includes(seeded.personal.id), true);
    assert.equal(stored['legacyMigration.v1'].done, false);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('cancellation before incomplete pending recovery preserves pending pointer and re-drives the same session id on retry', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const pendingId = '71000000-0000-4000-8000-000000000001';
    const harness = await createHarness({
        simulator,
        storageData: {
            windowToSession: { '101': seeded.work.id, '102': seeded.personal.id },
            'legacyMigration.v1.pendingImport': {
                legacyFolderId: seeded.work.id,
                bookmarkFolderId: seeded.work.id,
                sessionId: pendingId,
                startedAt: 4321
            }
        }
    });
    await harness.driver.runTransaction(['nodes', 'shadowContainers'], 'readwrite', tx => {
        tx.put('nodes', {
            logicalId: 'partial-cancel-node',
            sessionId: pendingId,
            kind: 'tab',
            containerId: pendingId,
            label: 1048576,
            revision: 0,
            url: 'https://partial-cancel.example/',
            title: 'Partial Cancel Tab'
        });
        tx.put('shadowContainers', {
            containerId: pendingId,
            bookmarkContainerId: seeded.work.id,
            baseOrderHash: null,
            status: 'ok',
            updatedAt: 1
        });
    });
    let cleanupCalls = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };

    const pausedRun = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger,
        shouldContinue: async () => false
    });
    assert.equal(pausedRun.paused, true);
    assert.equal(cleanupCalls, 0, 'cancelled pause must not run destructive recovery cleanup');
    const preservedPending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(preservedPending && preservedPending.sessionId === pendingId, 'pending pointer keeps the checkpointed session id');
    assert.equal(preservedPending.legacyFolderId, seeded.work.id);
    assert.ok(await harness.driver.read('nodes', 'partial-cancel-node'), 'cancelled pause leaves partial rows for next recovery');

    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(retry.migratedSessions, 2);
    assert.ok(cleanupCalls >= 1, 'retry recovery cleaned the incomplete pending session');
    const workImport = importCalls.find(args => args.sessionFolderIds?.[0] === seeded.work.id);
    assert.ok(workImport);
    assert.equal(workImport.sessionId, pendingId, 'retry re-drives the preserved checkpointed session id');
    assert.equal(harness.storage.data.windowToSession['101'], pendingId);
    assert.equal(await harness.driver.read('nodes', 'partial-cancel-node'), undefined);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false);
    assert.deepEqual((await harness.repo.listSessions()).map(session => session.name).sort(), ['Personal', 'Work Session']);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('complete pending import is preserved without destructive cleanup when shadow index cannot be loaded', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const mappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const completeSessionId = mappings[0].sessionId;
    harness.storage.data.windowToSession = { '101': seeded.work.id, '102': seeded.personal.id };
    harness.storage.data['legacyMigration.v1.pendingImport'] = {
        legacyFolderId: seeded.personal.id,
        bookmarkFolderId: seeded.personal.id,
        sessionId: completeSessionId,
        startedAt: 4321
    };
    let cleanupCalls = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };
    let failIndex = true;
    const originalEnsureIndex = harness.importer.ensureShadowIndex.bind(harness.importer);
    harness.importer.ensureShadowIndex = async (...args) => {
        if (failIndex) throw new Error('simulated shadow index read failure');
        return originalEnsureIndex(...args);
    };

    await assert.rejects(
        () => runLegacyMigration({
            repository: harness.repo,
            chrome: harness.chrome,
            importer: harness.importer,
            logger: harness.logger
        }),
        error => error?.code === 'SHADOW_INDEX_UNAVAILABLE'
    );
    assert.equal(cleanupCalls, 0, 'unverified pending import must not be deleted when shadow mappings cannot be read');
    assert.ok(await harness.repo.getSession(completeSessionId), 'complete pending session survives index failure');
    const preservedPending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(preservedPending && preservedPending.sessionId === completeSessionId, 'pending pointer survives index failure');
    assert.equal(harness.storage.data['legacyMigration.v1']?.done ?? false, false);

    failIndex = false;
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(harness.storage.data.windowToSession['102'], completeSessionId);
    assert.equal((await harness.repo.listSessions()).length, 2);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
});

test('node-index read failure during pending-import verification fails non-destructively and retry promotes without re-import', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const mappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const completeSessionId = mappings[0].sessionId;
    harness.storage.data.windowToSession = { '101': seeded.work.id, '102': seeded.personal.id };
    harness.storage.data['legacyMigration.v1.pendingImport'] = {
        legacyFolderId: seeded.personal.id,
        bookmarkFolderId: seeded.personal.id,
        sessionId: completeSessionId,
        startedAt: 4321
    };
    let cleanupCalls = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };
    const originalGetAllByIndex = harness.driver.getAllByIndex.bind(harness.driver);
    let failNodeReadOnce = true;
    harness.driver.getAllByIndex = async (storeName, indexName, key) => {
        if (failNodeReadOnce && storeName === 'nodes' && indexName === 'bySessionId' && key === completeSessionId) {
            failNodeReadOnce = false;
            throw new Error('injected node index read failure');
        }
        return originalGetAllByIndex(storeName, indexName, key);
    };

    await assert.rejects(
        () => runLegacyMigration({
            repository: harness.repo,
            chrome: harness.chrome,
            importer: harness.importer,
            logger: harness.logger
        }),
        error => error?.code === 'SHADOW_INDEX_UNAVAILABLE'
    );
    assert.equal(cleanupCalls, 0, 'unverified pending node rows must not trigger destructive cleanup');
    assert.ok(await harness.repo.getSession(completeSessionId), 'complete pending session survives the node-index read failure');
    const preservedPending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(preservedPending && preservedPending.sessionId === completeSessionId, 'pending pointer survives the node-index read failure');
    assert.equal(harness.storage.data['legacyMigration.v1']?.done ?? false, false);

    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.deepEqual(
        importCalls.map(args => args.sessionFolderIds[0]),
        [seeded.work.id],
        'the complete pending Personal import is promoted without re-import after verification succeeds'
    );
    assert.equal(harness.storage.data.windowToSession['102'], completeSessionId);
    const sessions = await harness.repo.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions.filter(session => session.name === 'Personal').length, 1);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false);
});

test('cancelled pending recovery with node-index read failure pauses non-destructively and retry promotes without re-import', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const mappings = await harness.importer.importInitialFromBookmarks({
        rootBookmarkId: seeded.root.id,
        sessionFolderIds: [seeded.personal.id],
        forceNewSession: true,
        allowTakeover: false
    });
    const completeSessionId = mappings[0].sessionId;
    harness.storage.data.windowToSession = { '101': seeded.work.id, '102': seeded.personal.id };
    harness.storage.data['legacyMigration.v1.pendingImport'] = {
        legacyFolderId: seeded.personal.id,
        bookmarkFolderId: seeded.personal.id,
        sessionId: completeSessionId,
        startedAt: 4321
    };
    let cleanupCalls = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };
    const originalGetAllByIndex = harness.driver.getAllByIndex.bind(harness.driver);
    let failNodeReadOnce = true;
    harness.driver.getAllByIndex = async (storeName, indexName, key) => {
        if (failNodeReadOnce && storeName === 'nodes' && indexName === 'bySessionId' && key === completeSessionId) {
            failNodeReadOnce = false;
            throw new Error('injected cancelled node index read failure');
        }
        return originalGetAllByIndex(storeName, indexName, key);
    };

    const pausedRun = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger,
        shouldContinue: async () => false
    });

    assert.equal(pausedRun.paused, true, 'cancelled node-read failure returns a clean paused result instead of rejecting');
    assert.equal(pausedRun.ran, false);
    assert.equal(cleanupCalls, 0, 'cancelled verification failure must not run destructive cleanup');
    assert.ok(harness.logs.some(line => /pending import verification unavailable during cancellation/i.test(line)), 'cancelled verification failure is logged');
    assert.ok(await harness.repo.getSession(completeSessionId), 'complete pending session survives the cancelled verification failure');
    const preservedPending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(preservedPending && preservedPending.sessionId === completeSessionId, 'pending pointer keeps the checkpointed session id');
    assert.equal(preservedPending.legacyFolderId, seeded.personal.id);
    assert.equal(harness.storage.data['legacyMigration.v1']?.done ?? false, false);
    const pendingNodes = await originalGetAllByIndex('nodes', 'bySessionId', completeSessionId);
    assert.ok(pendingNodes.length > 0, 'pending session node rows remain available for later verification');

    const importCalls = [];
    const spyImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: spyImporter,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.deepEqual(
        importCalls.map(args => args.sessionFolderIds[0]),
        [seeded.work.id],
        'complete pending Personal import is promoted without re-import after cancelled verification failure'
    );
    assert.equal(harness.storage.data.windowToSession['102'], completeSessionId);
    assert.equal((await harness.repo.listSessions()).length, 2);
    assert.equal((await harness.repo.listSessions()).filter(session => session.name === 'Personal').length, 1);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false);
    assert.equal(cleanupCalls, 0);
});

test('cleanup failure during a failed import preserves pending pointer and checkpointed session id for retry', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: { windowToSession: { '101': seeded.work.id } } });
    let capturedPendingId = null;
    const importCalls = [];
    let failWorkOnce = true;
    const faultImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    importCalls.push(structuredClone(args));
                    if (failWorkOnce && args.sessionFolderIds?.[0] === seeded.work.id) {
                        failWorkOnce = false;
                        capturedPendingId = args.sessionId;
                        await harness.driver.runTransaction(['nodes'], 'readwrite', tx => {
                            tx.put('nodes', {
                                logicalId: 'partial-cleanup-node',
                                sessionId: capturedPendingId,
                                kind: 'tab',
                                containerId: capturedPendingId,
                                label: 1048576,
                                revision: 0,
                                url: 'https://partial-cleanup.example/',
                                title: 'Partial Cleanup Tab'
                            });
                        });
                        throw new Error('injected work import failure');
                    }
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    let cleanupFailures = 0;
    const originalCleanup = harness.repo.cleanupPendingImportSession.bind(harness.repo);
    harness.repo.cleanupPendingImportSession = async (...args) => {
        if (cleanupFailures === 0) {
            cleanupFailures += 1;
            throw new Error('injected cleanup failure');
        }
        return originalCleanup(...args);
    };

    await assert.rejects(
        () => runLegacyMigration({
            repository: harness.repo,
            chrome: harness.chrome,
            importer: faultImporter,
            logger: harness.logger
        }),
        /injected cleanup failure/
    );
    assert.ok(capturedPendingId);
    const pending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(pending && pending.sessionId === capturedPendingId, 'cleanup failure preserves the pending pointer and session id');
    assert.equal(pending.legacyFolderId, seeded.work.id);
    assert.ok(await harness.driver.read('nodes', 'partial-cleanup-node'), 'partial rows remain until cleanup succeeds');
    assert.equal(harness.storage.data['legacyMigration.v1']?.done ?? false, false);

    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: faultImporter,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(cleanupFailures, 1);
    assert.equal(harness.storage.data.windowToSession['101'], capturedPendingId, 'retry re-drives the preserved pending session id');
    assert.equal(await harness.driver.read('nodes', 'partial-cleanup-node'), undefined);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false);
    assert.deepEqual((await harness.repo.listSessions()).map(session => session.name).sort(), ['Personal', 'Work Session']);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('failed folder import with successful cleanup preserves pending pointer so retry re-drives the exact pending session id', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: { windowToSession: { '101': seeded.work.id } } });
    let capturedPendingId = null;
    let failWorkOnce = true;
    const faultImporter = new Proxy(harness.importer, {
        get(target, property) {
            if (property === 'importInitialFromBookmarks') {
                return async args => {
                    if (failWorkOnce && args.sessionFolderIds?.[0] === seeded.work.id) {
                        failWorkOnce = false;
                        capturedPendingId = args.sessionId;
                        await harness.driver.runTransaction(['nodes'], 'readwrite', tx => {
                            tx.put('nodes', {
                                logicalId: 'partial-success-cleanup-node',
                                sessionId: capturedPendingId,
                                kind: 'tab',
                                containerId: capturedPendingId,
                                label: 1048576,
                                revision: 0,
                                url: 'https://partial-success-cleanup.example/',
                                title: 'Partial Success Cleanup Tab'
                            });
                        });
                        throw new Error('injected work import failure for cleanup success');
                    }
                    return target.importInitialFromBookmarks(args);
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });

    await assert.rejects(
        () => runLegacyMigration({
            repository: harness.repo,
            chrome: harness.chrome,
            importer: faultImporter,
            logger: harness.logger
        }),
        /injected work import failure for cleanup success/
    );
    assert.ok(capturedPendingId);
    const pending = harness.storage.data['legacyMigration.v1.pendingImport'];
    assert.ok(pending && pending.sessionId === capturedPendingId, 'cleanup success still preserves pending pointer for exact-id retry');
    assert.equal(await harness.driver.read('nodes', 'partial-success-cleanup-node'), undefined);
    assert.equal(await harness.repo.getSession(capturedPendingId), null);

    const retry = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: faultImporter,
        logger: harness.logger
    });
    assert.equal(retry.ran, true);
    assert.equal(harness.storage.data.windowToSession['101'], capturedPendingId, 'retry re-drives the exact pending session id after cleanup success');
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(Boolean(harness.storage.data['legacyMigration.v1.pendingImport']), false);
    assert.deepEqual((await harness.repo.listSessions()).map(session => session.name).sort(), ['Personal', 'Work Session']);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('legacy reference to a bookmark folder outside matching roots is treated as stale without reading its subtree', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const work = await simulator.create({ parentId: root.id, title: 'Work Session' });
    await simulator.create({ parentId: work.id, title: 'Work tab', url: 'https://work.example/' });
    const personal = await simulator.create({ parentId: root.id, title: 'Personal' });
    await simulator.create({ parentId: personal.id, title: 'Personal tab', url: 'https://personal.example/' });
    const unrelated = await simulator.create({ parentId: '1', title: 'Unrelated User Folder' });
    await simulator.create({ parentId: unrelated.id, title: 'User Bookmark', url: 'https://unrelated.example/' });
    const harness = await createHarness({
        simulator,
        storageData: { windowToSession: { '101': work.id, '102': unrelated.id } }
    });
    harness.instrumentation.calls.length = 0;
    const result = await runLegacyMigration({
        repository: harness.repo,
        chrome: harness.chrome,
        importer: harness.importer,
        logger: harness.logger
    });
    assert.equal(result.ran, true);
    assert.equal(result.migratedSessions, 2);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], new RegExp(String(unrelated.id)));
    const subtreeIds = harness.instrumentation.calls
        .filter(call => call.method === 'getSubTree')
        .map(call => String(call.args[0]))
        .sort();
    assert.deepEqual(subtreeIds, [String(work.id), String(personal.id)].sort(), 'outside-root folder subtree is never read');
    assert.equal(harness.storage.data.windowToSession['101'] && harness.storage.data.windowToSession['101'] !== work.id, true);
    assert.equal(Object.prototype.hasOwnProperty.call(harness.storage.data.windowToSession, '102'), false);
    const checkpoint = harness.storage.data['legacyMigration.v1'];
    assert.equal(Object.prototype.hasOwnProperty.call(checkpoint.sessionMap, unrelated.id), false);
    const sessions = await harness.repo.listSessions();
    assert.deepEqual(sessions.map(session => session.name).sort(), ['Personal', 'Work Session']);
    const nodes = await harness.driver.readAll('nodes');
    assert.equal(nodes.some(node => node.url === 'https://unrelated.example/'), false);
    assert.equal(harness.storage.data['legacyMigration.v1'].done, true);
    assert.equal(harness.instrumentation.writes().length, 0);
});

test('importBookmarkPlan writes the session row last and cleanupPendingImportSession removes only the explicit session', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBookmarkTree(simulator);
    const harness = await createHarness({ simulator, storageData: {} });
    const subtree = await harness.gateway.getSubTree(seeded.work.id);
    const plan = buildSessionImportPlan(subtree, {
        createUuid: createUuidFactory('80000000-0000-4000-8000-import'),
        now: 111
    });
    const sessionId = plan.sessionPlan.sessionId;

    let pausedResolve;
    const paused = new Promise(resolve => { pausedResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    const originalRunTransaction = harness.driver.runTransaction.bind(harness.driver);
    let intercepted = false;
    harness.driver.runTransaction = async (storeNames, mode, scopeFn, options) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        if (!intercepted && names.length === 1 && names[0] === 'sessions') {
            const pendingPuts = [];
            const probe = { put(storeName, value) { pendingPuts.push([storeName, value]); }, delete() {} };
            scopeFn(probe);
            if (pendingPuts.some(([storeName, value]) => storeName === 'sessions' && value?.sessionId === sessionId)) {
                intercepted = true;
                pausedResolve();
                await release;
                return originalRunTransaction(storeNames, mode, tx => {
                    for (const [storeName, value] of pendingPuts) tx.put(storeName, value);
                }, options);
            }
        }
        return originalRunTransaction(storeNames, mode, scopeFn, options);
    };

    const importPromise = harness.repo.importBookmarkPlan(plan, { validated: true });
    await rejectAfter(paused, 2000, 'session-row-last interception');
    assert.equal(await harness.driver.read('sessions', sessionId), undefined, 'partial imported session row must not be stored yet');
    const partialNodes = await harness.driver.getAllByIndex('nodes', 'bySessionId', sessionId);
    assert.ok(partialNodes.length > 0, 'node batches may already be committed while the session stays hidden');
    assert.equal(await harness.repo.getSession(sessionId), null);
    assert.deepEqual((await harness.repo.listSessions()).map(session => session.sessionId), []);
    releaseResolve();
    const imported = await rejectAfter(importPromise, 3000, 'importBookmarkPlan completion');
    assert.equal(imported.sessionId, sessionId);
    assert.ok(await harness.repo.getSession(sessionId));
    assert.ok((await harness.repo.listSessions()).some(session => session.sessionId === sessionId));

    const liveA = await harness.repo.createSession({ name: 'Live A' });
    await liveA.materialized;
    const liveB = await harness.repo.createSession({ name: 'Live B' });
    await liveB.materialized;
    const liveTab = await harness.repo.createTab({
        sessionId: liveA.value.sessionId,
        containerId: liveA.value.sessionId,
        url: 'https://live-a.example/',
        title: 'Live A Tab'
    });
    await liveTab.materialized;
    const pendingId = '81000000-0000-4000-8000-000000000099';
    await harness.driver.runTransaction(['nodes', 'shadowContainers', 'shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('nodes', {
            logicalId: 'pending-logical',
            sessionId: pendingId,
            kind: 'tab',
            containerId: pendingId,
            label: 1048576,
            revision: 0,
            url: 'https://pending.example/',
            title: 'Pending Tab'
        });
        tx.put('shadowContainers', {
            containerId: pendingId,
            bookmarkContainerId: 'folder-pending',
            baseOrderHash: null,
            status: 'ok',
            updatedAt: 1
        });
        tx.put('shadowLinks', {
            bookmarkId: 'bookmark-pending',
            logicalId: 'pending-logical',
            kind: 'tab',
            baseTitle: 'Pending Tab',
            baseUrl: 'https://pending.example/',
            baseParentBookmarkId: 'folder-pending',
            lastExportedRevision: 0,
            updatedAt: 1
        });
        tx.put('exportOutbox', { logicalId: 'pending-logical', operation: 'upsert', seq: 99, revision: 0 });
    });
    await harness.repo.reloadCacheFromStore();
    const cleanup = await harness.repo.cleanupPendingImportSession(pendingId, { bookmarkFolderId: 'folder-pending' });
    assert.equal(cleanup.deleted, true);
    assert.deepEqual(await harness.driver.getAllByIndex('nodes', 'bySessionId', pendingId), []);
    assert.equal(await harness.driver.read('shadowContainers', pendingId), undefined);
    assert.equal(await harness.driver.read('shadowLinks', 'bookmark-pending'), undefined);
    assert.equal(await harness.driver.read('exportOutbox', 'pending-logical'), undefined);
    assert.equal(await harness.repo.getNode('pending-logical'), null);
    assert.ok(await harness.repo.getSession(liveA.value.sessionId), 'concurrent live session A preserved');
    assert.ok(await harness.repo.getSession(liveB.value.sessionId), 'concurrent live session B preserved');
    assert.equal((await harness.driver.getAllByIndex('nodes', 'bySessionId', liveA.value.sessionId)).length, 1);
    assert.ok(await harness.repo.getSession(sessionId), 'imported session preserved');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';
import { BookmarkImporter } from '../../src/core/bookmark-importer.js';
import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { SessionService } from '../../src/core/session-service.js';
import { runLegacyMigration } from '../../src/core/legacy-migration.js';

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
        const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
        repo = new LogicalRepository({
            store: driver,
            pipeline,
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
    await harness.repo.materializePending();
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
    await harness.repo.materializePending();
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
                // Simulate an import that committed a partial session, tab and shadow mappings before throwing.
                const receipt = await harness.repo.createSession({ name: 'Partial Personal' });
                await receipt.materialized;
                partialSessionId = receipt.value.sessionId;
                const tabReceipt = await harness.repo.createTab({
                    sessionId: partialSessionId,
                    containerId: partialSessionId,
                    url: 'https://partial.example/',
                    title: 'Partial tab',
                    anchorLogicalId: null,
                    relation: 'after'
                });
                await tabReceipt.materialized;
                partialLogicalId = tabReceipt.value.logicalId;
                await harness.driver.runTransaction(['shadowContainers', 'shadowLinks'], 'readwrite', tx => {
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

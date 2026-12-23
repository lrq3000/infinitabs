import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { SessionEventBridge } from '../../src/core/session-event-bridge.js';

const createHarness = async ({ maxPageSize, maxItemsPerCall, windowToSession = {}, chrome = null, getWindowToSession = null } = {}) => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    let counter = 0;
    const repo = new LogicalRepository({
        store: driver,
        pipeline,
        cacheSize: 32,
        createUuid: () => `logical-${++counter}`,
        clock: () => 1000 + (++counter)
    });
    await repo.init();
    const messages = [];
    const binding = { ...windowToSession };
    const options = {
        repository: repo,
        getWindowToSession: getWindowToSession ?? (() => ({ ...binding })),
        sendMessage: async message => { messages.push(structuredClone(message)); }
    };
    if (maxPageSize !== undefined) options.maxPageSize = maxPageSize;
    if (maxItemsPerCall !== undefined) options.maxItemsPerCall = maxItemsPerCall;
    if (chrome !== null) options.chrome = chrome;
    const bridge = new SessionEventBridge(options);
    return { driver, pipeline, repo, bridge, messages, binding };
};

const createSession = async (repo, name) => {
    const receipt = await repo.createSession({ name });
    await receipt.materialized;
    return receipt.value;
};

const createTab = async (repo, sessionId, url, title, containerId = sessionId, extra = {}) => {
    const receipt = await repo.createTab({ sessionId, containerId, url, title, ...extra });
    await receipt.materialized;
    return receipt.value;
};

const settle = async () => {
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
};

test('event bridge routes deltas only to bound windows and maps every repository event type into compact LOGICAL_NODES_CHANGED messages', async () => {
    const harness = await createHarness();
    const { repo, bridge, messages, binding } = harness;
    const sessionA = await createSession(repo, 'Alpha');
    const sessionB = await createSession(repo, 'Beta');
    const sessionC = await createSession(repo, 'Unbound');
    binding['10'] = sessionA.sessionId;
    binding['20'] = sessionB.sessionId;
    bridge.start();
    assert.equal(bridge.isStarted, true);

    // createTab emits node-upsert and session-meta; only window 10 is bound to session A.
    messages.length = 0;
    const tabA1 = await createTab(repo, sessionA.sessionId, 'https://a1.test/', 'A1');
    const tabA2 = await createTab(repo, sessionA.sessionId, 'https://a2.test/', 'A2');
    assert.ok(messages.length >= 2);
    assert.ok(messages.every(message => message.type === 'LOGICAL_NODES_CHANGED'));
    assert.ok(messages.every(message => message.windowId === 10));
    assert.ok(messages.every(message => message.sessionId === sessionA.sessionId));
    assert.ok(messages.every(message => message.durabilityState === 'pending-journal'));
    assert.ok(messages.every(message => message.corrective === false), 'ordinary pending events must explicitly carry corrective:false');
    assert.ok(messages.every(message => !Object.prototype.hasOwnProperty.call(message, 'logicalTabs')));
    assert.ok(messages.every(message => JSON.stringify(message).length < 4000));
    const upsertA1 = messages.find(message => message.upserts.some(node => node.logicalId === tabA1.logicalId));
    assert.ok(upsertA1);
    assert.equal(upsertA1.upserts.length, 1);
    assert.equal(upsertA1.upserts[0].title, 'A1');
    assert.deepEqual(upsertA1.moved, []);
    assert.deepEqual(upsertA1.deleted, []);
    assert.deepEqual(upsertA1.liveChanges, []);
    const sessionMetaA = messages.find(message => message.sessionMeta && message.sessionMeta.logicalTabCount === 2);
    assert.ok(sessionMetaA);
    assert.deepEqual(Object.keys(sessionMetaA.sessionMeta).sort(), ['lastActiveLogicalId', 'logicalTabCount', 'name']);
    assert.ok(messages.every(message => message.windowId !== 20));

    // Session B metadata update reaches only window 20 with one upsert.
    messages.length = 0;
    const tabB1 = await createTab(repo, sessionB.sessionId, 'https://b1.test/', 'B1');
    assert.ok(messages.length >= 2);
    assert.ok(messages.every(message => message.windowId === 20 && message.sessionId === sessionB.sessionId));
    messages.length = 0;
    const updateB = await repo.updateTabMetadata(tabB1.logicalId, { title: 'B1 Updated' });
    await updateB.materialized;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].windowId, 20);
    assert.equal(messages[0].upserts.length, 1);
    assert.equal(messages[0].upserts[0].title, 'B1 Updated');
    assert.ok(messages.every(message => message.windowId !== 10));

    // Move emits one compact moved record with anchor/relation/revision.
    messages.length = 0;
    const move = await repo.moveNodes([tabA2.logicalId], sessionA.sessionId, { anchorLogicalId: tabA1.logicalId, relation: 'before' });
    await move.materialized;
    const moveMessage = messages.find(message => message.moved.length > 0);
    assert.ok(moveMessage);
    assert.equal(moveMessage.windowId, 10);
    assert.equal(moveMessage.moved.length, 1);
    assert.deepEqual(
        {
            logicalId: moveMessage.moved[0].logicalId,
            containerId: moveMessage.moved[0].containerId,
            anchorLogicalId: moveMessage.moved[0].anchorLogicalId,
            relation: moveMessage.moved[0].relation
        },
        {
            logicalId: tabA2.logicalId,
            containerId: sessionA.sessionId,
            anchorLogicalId: tabA1.logicalId,
            relation: 'before'
        }
    );
    assert.ok(Number.isSafeInteger(moveMessage.moved[0].revision) && moveMessage.moved[0].revision >= 2);
    assert.ok(messages.every(message => !message.upserts.some(node => node.logicalId === tabA1.logicalId && node.title === 'A1' && message === moveMessage)));

    // Live attachment/detachment emit liveChanges with small liveTabIds and the target windowId, no node arrays.
    messages.length = 0;
    const attach = await repo.attachLive({
        nativeTabId: 501,
        windowId: 10,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: 'https://a1.test/',
        lastKnownTitle: 'A1'
    }, tabA1.logicalId);
    await attach.materialized;
    const liveMessage = messages.find(message => message.liveChanges.length > 0);
    assert.ok(liveMessage);
    assert.equal(liveMessage.windowId, 10);
    assert.equal(liveMessage.liveChanges.length, 1);
    assert.equal(liveMessage.liveChanges[0].logicalId, tabA1.logicalId);
    assert.deepEqual(liveMessage.liveChanges[0].liveTabIds, [501]);
    assert.equal(liveMessage.liveChanges[0].windowId, 10);
    assert.deepEqual(liveMessage.upserts, []);

    messages.length = 0;
    const detach = await repo.detachLive(501, { expectedLogicalId: tabA1.logicalId });
    await detach.materialized;
    const detachMessage = messages.find(message => message.liveChanges.length > 0);
    assert.ok(detachMessage);
    assert.deepEqual(detachMessage.liveChanges[0].liveTabIds, []);

    // Active change maps to activeLogicalId plus bounded sessionMeta.
    messages.length = 0;
    const activeReceipt = await repo.setLastActiveLogical(sessionA.sessionId, tabA1.logicalId);
    await activeReceipt.materialized;
    const activeMessage = messages.find(message => message.activeLogicalId === tabA1.logicalId);
    assert.ok(activeMessage);
    assert.equal(activeMessage.windowId, 10);
    assert.equal(activeMessage.sessionId, sessionA.sessionId);
    assert.equal(activeMessage.sessionMeta.name, 'Alpha');
    assert.deepEqual(activeMessage.upserts, []);

    // Session metadata update maps to sessionMeta only and reaches only the bound window.
    messages.length = 0;
    const rename = await repo.updateSessionMeta(sessionA.sessionId, { name: 'Alpha Renamed' });
    await rename.materialized;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].windowId, 10);
    assert.equal(messages[0].sessionMeta.name, 'Alpha Renamed');
    assert.equal(messages[0].activeLogicalId, null);
    assert.deepEqual(messages[0].upserts, []);
    assert.deepEqual(messages[0].moved, []);
    assert.deepEqual(messages[0].deleted, []);
    assert.deepEqual(messages[0].liveChanges, []);

    // Deletion emits compact deleted entry.
    messages.length = 0;
    const deleteReceipt = await repo.deleteNodes([tabA2.logicalId]);
    await deleteReceipt.materialized;
    const deleteMessage = messages.find(message => message.deleted.length > 0);
    assert.ok(deleteMessage);
    assert.equal(deleteMessage.windowId, 10);
    assert.deepEqual(Object.keys(deleteMessage.deleted[0]).sort(), ['logicalId', 'revision']);
    assert.equal(deleteMessage.deleted[0].logicalId, tabA2.logicalId);

    // Unbound session events produce no messages at all.
    messages.length = 0;
    await createTab(repo, sessionC.sessionId, 'https://unbound.test/', 'Unbound');
    const renameC = await repo.updateSessionMeta(sessionC.sessionId, { name: 'Still Unbound' });
    await renameC.materialized;
    assert.equal(messages.length, 0);

    // Multiple windows bound to one session each receive their own windowId message.
    binding['30'] = sessionA.sessionId;
    messages.length = 0;
    const secondUpdate = await repo.updateTabMetadata(tabA1.logicalId, { title: 'A1 v2' });
    await secondUpdate.materialized;
    const targetWindows = messages.map(message => message.windowId).sort((left, right) => left - right);
    assert.deepEqual(targetWindows, [10, 30]);
    assert.ok(messages.every(message => message.upserts.length === 1 && message.upserts[0].logicalId === tabA1.logicalId));

    // Stop cleanly silences events; repeated start does not duplicate deliveries.
    bridge.stop();
    assert.equal(bridge.isStarted, false);
    messages.length = 0;
    const afterStop = await repo.updateTabMetadata(tabA1.logicalId, { title: 'A1 v3' });
    await afterStop.materialized;
    assert.equal(messages.length, 0);
    bridge.start();
    bridge.start();
    messages.length = 0;
    const afterRestart = await repo.updateTabMetadata(tabA1.logicalId, { title: 'A1 v4' });
    await afterRestart.materialized;
    assert.ok(messages.length >= 1);
    assert.ok(messages.every(message => message.windowId === 10 || message.windowId === 30));
    assert.ok(messages.filter(message => message.upserts.length > 0).every(message => message.upserts.length === 1));
    assert.equal(messages.filter(message => message.upserts.length > 0).length, 2);
});

test('event bridge sends only the changed item for a 5,000-node session and tolerates rejecting sendMessage', async () => {
    const harness = await createHarness();
    const { driver, repo, bridge, messages, binding } = harness;
    const receipt = await repo.createSession({ name: 'Big Session' });
    await receipt.materialized;
    const session = receipt.value;
    const total = 5000;
    for (let offset = 0; offset < total; offset += 500) {
        await driver.runTransaction(['nodes'], 'readwrite', tx => {
            for (let index = offset; index < Math.min(total, offset + 500); index += 1) {
                tx.put('nodes', {
                    logicalId: `big-${index}`,
                    sessionId: session.sessionId,
                    kind: 'tab',
                    containerId: session.sessionId,
                    label: (index + 1) * 1000,
                    revision: 1,
                    url: `https://big.test/${index}`,
                    title: `Big ${index}`,
                    createdAt: 1,
                    updatedAt: 1
                });
            }
        });
    }
    await driver.runTransaction(['sessions'], 'readwrite', tx => {
        tx.put('sessions', {
            ...session,
            rootItemCount: total,
            logicalTabCount: total
        });
    });
    await repo.reloadCacheFromStore();
    binding['44'] = session.sessionId;
    bridge.start();
    messages.length = 0;

    const changed = await repo.updateTabMetadata('big-2500', { title: 'Only Changed', url: 'https://big.test/2500-changed' });
    await changed.materialized;
    assert.equal(messages.length, 1);
    const message = messages[0];
    assert.equal(message.type, 'LOGICAL_NODES_CHANGED');
    assert.equal(message.windowId, 44);
    assert.equal(message.sessionId, session.sessionId);
    assert.equal(message.upserts.length, 1);
    assert.equal(message.upserts[0].logicalId, 'big-2500');
    assert.equal(message.upserts[0].title, 'Only Changed');
    assert.ok(!JSON.stringify(message).includes('big-1'));
    assert.ok(JSON.stringify(message).length < 2000, 'delta payload stays bounded independently of session size');

    // A rejecting sendMessage must not throw or produce unhandled rejections for repository events.
    let rejections = 0;
    const onUnhandled = () => { rejections += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
        bridge.sendMessage = async () => { throw new Error('no runtime listener'); };
        const another = await repo.updateTabMetadata('big-2500', { title: 'Again' });
        await another.materialized;
        await settle();
        const sessionMeta = await repo.updateSessionMeta(session.sessionId, { name: 'Big Renamed' });
        await sessionMeta.materialized;
        await settle();
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
    assert.equal(rejections, 0);
});

test('event bridge query handlers implement bounded Section 12 protocol messages', async () => {
    const harness = await createHarness({ maxPageSize: 8 });
    const { repo, bridge, messages, binding } = harness;
    const sessionA = await createSession(repo, 'Query A');
    const sessionB = await createSession(repo, 'Query B');
    binding['7'] = sessionA.sessionId;
    const created = [];
    for (let index = 0; index < 30; index += 1) {
        created.push(await createTab(repo, sessionA.sessionId, `https://page.test/${index}`, `Page ${index}`));
    }
    const activeReceipt = await repo.setLastActiveLogical(sessionA.sessionId, created[5].logicalId);
    await activeReceipt.materialized;

    // GET_SESSION_META
    const meta = await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 7 });
    assert.deepEqual(meta, {
        sessionId: sessionA.sessionId,
        name: 'Query A',
        lastActiveLogicalId: created[5].logicalId,
        logicalTabCount: 30,
        rootItemCount: 30,
        activeNativeTabId: null
    });
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 999 }), null);
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: null }), null);
    binding['8'] = 'missing-session';
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 8 }), null);
    delete binding['8'];

    // GET_CONTAINER_PAGE caps requested limit to maxPageSize and never fetches the full container.
    const pageCalls = [];
    const originalGetContainerPage = repo.getContainerPage.bind(repo);
    repo.getContainerPage = async (containerId, options = {}) => {
        pageCalls.push({ containerId, ...options });
        return originalGetContainerPage(containerId, options);
    };
    pageCalls.length = 0;
    const firstPage = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        limit: 100000
    });
    assert.equal(firstPage.containerId, sessionA.sessionId);
    assert.equal(firstPage.items.length, 8);
    assert.equal(firstPage.childCount, 30);
    assert.equal(firstPage.hasMoreBefore, false);
    assert.equal(firstPage.hasMoreAfter, true);
    assert.equal(pageCalls.length, 1);
    assert.ok(pageCalls.every(call => call.limit <= 8));
    assert.deepEqual(firstPage.items.map(node => node.logicalId), created.slice(0, 8).map(node => node.logicalId));

    // Cursor paging after a label and reverse paging from the end.
    pageCalls.length = 0;
    const afterPage = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        afterLabel: created[7].label,
        direction: 'next',
        limit: 3
    });
    assert.deepEqual(afterPage.items.map(node => node.logicalId), created.slice(8, 11).map(node => node.logicalId));
    assert.equal(afterPage.hasMoreBefore, true);
    assert.equal(afterPage.hasMoreAfter, true);
    assert.ok(pageCalls.every(call => call.limit <= 8));

    pageCalls.length = 0;
    const prevPage = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        direction: 'prev',
        limit: 4
    });
    assert.deepEqual(prevPage.items.map(node => node.logicalId), created.slice(-4).map(node => node.logicalId));
    assert.equal(prevPage.hasMoreBefore, true);
    assert.equal(prevPage.hasMoreAfter, false);
    assert.ok(pageCalls.every(call => call.limit <= 8));
    assert.ok(pageCalls.length === 1 && pageCalls[0].beforeLabel > 0);

    // anchorLogicalId centers a bounded window around the anchor label and includes the anchor.
    pageCalls.length = 0;
    const anchor = created[15];
    const anchored = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        anchorLogicalId: anchor.logicalId,
        limit: 9
    });
    assert.ok(anchored.items.length <= 8);
    assert.equal(anchored.items.length, 8);
    const anchorIndex = anchored.items.findIndex(node => node.logicalId === anchor.logicalId);
    assert.ok(anchorIndex >= 0);
    assert.equal(anchored.items.filter(node => node.logicalId === anchor.logicalId).length, 1);
    assert.deepEqual(anchored.items.map(node => node.logicalId), created.slice(11, 19).map(node => node.logicalId));
    assert.equal(anchored.hasMoreBefore, true);
    assert.equal(anchored.hasMoreAfter, true);
    assert.equal(anchored.childCount, 30);
    assert.ok(pageCalls.length <= 2);
    assert.ok(pageCalls.every(call => call.limit <= 8));
    assert.ok(anchored.items.every((node, index) => index === 0 || anchored.items[index - 1].label < node.label));

    pageCalls.length = 0;
    const anchorFirst = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        anchorLogicalId: created[0].logicalId,
        limit: 5
    });
    assert.equal(anchorFirst.hasMoreBefore, false);
    assert.equal(anchorFirst.hasMoreAfter, true);
    assert.equal(anchorFirst.items[0].logicalId, created[0].logicalId);
    assert.ok(anchorFirst.items.length <= 5);

    pageCalls.length = 0;
    const anchorLast = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        anchorLogicalId: created[29].logicalId,
        limit: 5
    });
    assert.equal(anchorLast.hasMoreBefore, true);
    assert.equal(anchorLast.hasMoreAfter, false);
    assert.equal(anchorLast.items.at(-1).logicalId, created[29].logicalId);
    assert.ok(anchorLast.items.length <= 5);

    pageCalls.length = 0;
    const anchorSingleton = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        anchorLogicalId: anchor.logicalId,
        limit: 1
    });
    assert.deepEqual(anchorSingleton.items.map(node => node.logicalId), [anchor.logicalId]);
    assert.equal(anchorSingleton.hasMoreBefore, true);
    assert.equal(anchorSingleton.hasMoreAfter, true);

    // Missing anchor falls back to one bounded directional page without scanning.
    pageCalls.length = 0;
    const missingAnchor = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionA.sessionId,
        containerId: sessionA.sessionId,
        anchorLogicalId: 'missing-anchor',
        limit: 50
    });
    assert.equal(missingAnchor.items.length, 8);
    assert.ok(pageCalls.length <= 2 && pageCalls.every(call => call.limit <= 8));

    // GET_SESSIONS_LIST returns summaries only.
    const sessionList = await bridge.handleMessage({ type: 'GET_SESSIONS_LIST' });
    assert.ok(Array.isArray(sessionList.sessions));
    assert.equal(sessionList.sessions.length, 2);
    const listedA = sessionList.sessions.find(entry => entry.sessionId === sessionA.sessionId);
    assert.deepEqual(listedA, {
        sessionId: sessionA.sessionId,
        name: 'Query A',
        lastActiveLogicalId: created[5].logicalId,
        logicalTabCount: 30
    });
    assert.ok(!JSON.stringify(sessionList).includes('logicalTabs'));
    assert.ok(!JSON.stringify(sessionList).includes('https://page.test'));

    // Unrecognized messages return null.
    assert.equal(await bridge.handleMessage({ type: 'UNKNOWN_MESSAGE' }), null);
    assert.equal(await bridge.handleMessage(null), null);
    assert.equal(await bridge.handleMessage({}), null);

    // sessionBound and notifySessionListChanged produce bounded SESSION_META / SESSIONS_LIST_CHANGED messages.
    messages.length = 0;
    await bridge.sessionBound(7, sessionA.sessionId);
    const boundMessage = messages.find(message => message.type === 'SESSION_META');
    assert.ok(boundMessage);
    assert.equal(boundMessage.windowId, 7);
    assert.equal(boundMessage.sessionId, sessionA.sessionId);
    assert.deepEqual(boundMessage.sessionMeta, {
        sessionId: sessionA.sessionId,
        name: 'Query A',
        lastActiveLogicalId: created[5].logicalId,
        logicalTabCount: 30,
        rootItemCount: 30
    });
    assert.ok(!JSON.stringify(boundMessage).includes('https://page.test'));

    messages.length = 0;
    await bridge.notifySessionListChanged();
    const listMessage = messages.find(message => message.type === 'SESSIONS_LIST_CHANGED');
    assert.ok(listMessage);
    assert.equal(listMessage.sessions.length, 2);
    assert.ok(listMessage.sessions.every(entry => !Object.prototype.hasOwnProperty.call(entry, 'logicalTabs')));
    repo.getContainerPage = originalGetContainerPage;
    void sessionB;
});

test('GET_LOGICAL_ITEMS chunks repository reads into at most maxItemsPerCall and merges flat results', async () => {
    const harness = await createHarness();
    const { driver, repo, bridge } = harness;
    // Seed 1,201 nodes directly so the test can verify exact ordering across three default-size batches.
    const total = 1201;
    for (let offset = 0; offset < total; offset += 500) {
        await driver.runTransaction(['nodes'], 'readwrite', tx => {
            for (let index = offset; index < Math.min(total, offset + 500); index += 1) {
                tx.put('nodes', {
                    logicalId: `bulk-${String(index).padStart(4, '0')}`,
                    sessionId: 'bulk-session',
                    kind: 'tab',
                    containerId: 'bulk-session',
                    label: (index + 1) * 1000,
                    revision: 1,
                    url: `https://bulk.test/${index}`,
                    title: `Bulk ${index}`,
                    createdAt: 1,
                    updatedAt: 1
                });
            }
        });
    }
    const chunkSizes = [];
    const originalGetNodesByIds = repo.getNodesByIds.bind(repo);
    repo.getNodesByIds = async logicalIds => {
        chunkSizes.push(logicalIds.length);
        return originalGetNodesByIds(logicalIds);
    };
    const logicalIds = Array.from({ length: total }, (_, index) => `bulk-${String(index).padStart(4, '0')}`);
    const result = await bridge.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds });
    assert.deepEqual(chunkSizes, [500, 500, 201]);
    assert.ok(chunkSizes.every(size => size <= 500));
    assert.equal(result.items.length, total);
    assert.equal(result.items[0].logicalId, 'bulk-0000');
    assert.equal(result.items.at(-1).logicalId, 'bulk-1200');
    assert.deepEqual(result.items.map(item => item.logicalId), logicalIds);

    // Custom maxItemsPerCall is respected and capped at 500 even when a larger value is configured.
    const customHarness = await createHarness({ maxItemsPerCall: 3 });
    const customChunks = [];
    const customOriginal = customHarness.repo.getNodesByIds.bind(customHarness.repo);
    customHarness.repo.getNodesByIds = async ids => {
        customChunks.push(ids.length);
        return customOriginal(ids);
    };
    const customResult = await customHarness.bridge.handleMessage({
        type: 'GET_LOGICAL_ITEMS',
        logicalIds: ['missing-1', 'missing-2', 'missing-3', 'missing-4', 'missing-5', 'missing-6', 'missing-7']
    });
    assert.deepEqual(customChunks, [3, 3, 1]);
    assert.deepEqual(customResult.items, []);

    const cappedHarness = await createHarness({ maxItemsPerCall: 9999 });
    assert.equal(cappedHarness.bridge.maxItemsPerCall, 500);
    const cappedChunks = [];
    const cappedOriginal = cappedHarness.repo.getNodesByIds.bind(cappedHarness.repo);
    cappedHarness.repo.getNodesByIds = async ids => {
        cappedChunks.push(ids.length);
        return cappedOriginal(ids);
    };
    const manyIds = Array.from({ length: 501 }, (_, index) => `none-${index}`);
    await cappedHarness.bridge.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: manyIds });
    assert.deepEqual(cappedChunks, [500, 1]);

    // Empty list avoids repository work; invalid input rejects.
    await assert.rejects(
        () => customHarness.bridge.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: 'not-an-array' }),
        /array/i
    );
    const emptyChunks = [];
    customHarness.repo.getNodesByIds = async ids => { emptyChunks.push(ids.length); return []; };
    assert.deepEqual(await customHarness.bridge.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: [] }), { items: [] });
    assert.deepEqual(emptyChunks, []);
});

test('GET_SESSION_META always includes activeNativeTabId from the active tab query', async () => {
    const queryCalls = [];
    const chrome = {
        tabs: {
            query: async queryInfo => {
                queryCalls.push(structuredClone(queryInfo));
                if (queryInfo?.windowId === 7 && queryInfo?.active === true) return [{ id: 4242, windowId: 7, active: true }];
                if (queryInfo?.windowId === 9 && queryInfo?.active === true) return [{ tabId: 5151, windowId: 9, active: true }];
                return [];
            }
        }
    };
    const harness = await createHarness({ chrome });
    const { repo, bridge, binding } = harness;
    const sessionA = await createSession(repo, 'Active Meta');
    binding['7'] = sessionA.sessionId;
    binding['8'] = sessionA.sessionId;
    binding['9'] = sessionA.sessionId;

    const meta = await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 7 });
    assert.equal(meta.activeNativeTabId, 4242);
    assert.ok(Object.prototype.hasOwnProperty.call(meta, 'activeNativeTabId'));
    assert.deepEqual(queryCalls.at(-1), { windowId: 7, active: true });

    const emptyMeta = await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 8 });
    assert.equal(emptyMeta.activeNativeTabId, null);
    assert.ok(Object.prototype.hasOwnProperty.call(emptyMeta, 'activeNativeTabId'));

    const tabIdMeta = await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 9 });
    assert.equal(tabIdMeta.activeNativeTabId, 5151);
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 999 }), null);
});

test('event bridge clamps maxPageSize to a floored range of 1 through 200', async () => {
    const harness = await createHarness();
    const cases = [
        { input: 0, expected: 1 },
        { input: -5, expected: 1 },
        { input: 0.5, expected: 1 },
        { input: undefined, expected: 200 },
        { input: 100000, expected: 200 }
    ];
    for (const { input, expected } of cases) {
        const bridge = new SessionEventBridge({ repository: harness.repo, maxPageSize: input });
        assert.equal(bridge.maxPageSize, expected, `maxPageSize ${String(input)} must clamp to ${expected}`);
    }
    const defaulted = new SessionEventBridge({ repository: harness.repo });
    assert.equal(defaulted.maxPageSize, 200);
});

test('event bridge caps oversized maxPageSize at 200 while preserving smaller custom caps', async () => {
    const capped = await createHarness({ maxPageSize: 100000 });
    assert.equal(capped.bridge.maxPageSize, 200);
    const session = await createSession(capped.repo, 'Capped Page');
    await createTab(capped.repo, session.sessionId, 'https://capped.test/0', 'Capped 0');
    const pageCalls = [];
    const originalGetContainerPage = capped.repo.getContainerPage.bind(capped.repo);
    capped.repo.getContainerPage = async (containerId, options = {}) => {
        pageCalls.push({ containerId, ...options });
        return originalGetContainerPage(containerId, options);
    };
    const page = await capped.bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: session.sessionId,
        containerId: session.sessionId,
        limit: 100000
    });
    assert.equal(pageCalls.length, 1);
    assert.equal(pageCalls[0].limit, 200);
    assert.ok(page.items.length <= 200);
    const small = await createHarness({ maxPageSize: 8 });
    assert.equal(small.bridge.maxPageSize, 8);
});

test('notifySessionListChanged preserves the prior sidebar list when listSessions rejects', async () => {
    const harness = await createHarness();
    const { repo, bridge, messages } = harness;
    const session = await createSession(repo, 'Still Listed');
    void session;
    const originalListSessions = repo.listSessions.bind(repo);
    repo.listSessions = async () => { throw new Error('list sessions failed'); };
    messages.length = 0;
    await bridge.notifySessionListChanged();
    assert.deepEqual(messages, [], 'must not broadcast an empty session list on repository failure');
    repo.listSessions = originalListSessions;
    await bridge.notifySessionListChanged();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'SESSIONS_LIST_CHANGED');
    assert.equal(messages[0].sessions.length, 1);
});

test('SessionEventBridge accepts plain Map/object getWindowToSession sources and functions returning a Map', async () => {
    const harness = await createHarness();
    const { repo } = harness;
    const session = await createSession(repo, 'Direct Mapping');
    const tab = await createTab(repo, session.sessionId, 'https://direct.test/', 'Direct');
    const directMap = new Map([[10, session.sessionId]]);
    const plainObject = { '10': session.sessionId };
    const functionMap = () => new Map([[10, session.sessionId]]);
    for (const source of [directMap, plainObject, functionMap]) {
        const messages = [];
        const bridge = new SessionEventBridge({
            repository: repo,
            getWindowToSession: source,
            sendMessage: async message => { messages.push(structuredClone(message)); }
        });
        bridge.handleDomainEvent({
            type: 'node-upsert',
            sessionId: session.sessionId,
            logicalId: tab.logicalId,
            node: { ...tab, title: 'Direct Update' },
            durabilityState: 'pending-journal'
        });
        assert.equal(messages.length, 1);
        assert.equal(messages[0].type, 'LOGICAL_NODES_CHANGED');
        assert.equal(messages[0].windowId, 10);
        assert.equal(messages[0].sessionId, session.sessionId);
    }
});

test('cross-session node-move removes the moved row from old session windows and upserts it in new session windows', async () => {
    const harness = await createHarness();
    const { repo, bridge, messages, binding } = harness;
    const sessionA = await createSession(repo, 'Move Source');
    const sessionB = await createSession(repo, 'Move Target');
    binding['10'] = sessionA.sessionId;
    binding['20'] = sessionB.sessionId;
    const tabA = await createTab(repo, sessionA.sessionId, 'https://move-a.test/', 'Move A');
    const tabB = await createTab(repo, sessionB.sessionId, 'https://move-b.test/', 'Move B');
    bridge.start();
    messages.length = 0;
    const moveReceipt = await repo.moveNodes([tabA.logicalId], sessionB.sessionId, { endOfContainer: true });
    await moveReceipt.materialized;

    const oldMessage = messages.find(message => message.windowId === 10
        && Array.isArray(message.deleted)
        && message.deleted.some(entry => entry.logicalId === tabA.logicalId));
    assert.ok(oldMessage, 'old-session window must receive a delta removing the moved logicalId');
    assert.equal(oldMessage.sessionId, sessionA.sessionId);
    assert.equal(oldMessage.crossSessionMoveOut, true);
    assert.equal(oldMessage.corrective, false);
    assert.equal(oldMessage.durabilityState, 'pending-journal');
    assert.deepEqual(oldMessage.moved, []);
    assert.deepEqual(oldMessage.upserts, []);

    const newMessage = messages.find(message => message.windowId === 20
        && ((Array.isArray(message.moved) && message.moved.some(entry => entry.logicalId === tabA.logicalId))
            || (Array.isArray(message.upserts) && message.upserts.some(node => node.logicalId === tabA.logicalId))));
    assert.ok(newMessage, 'new-session window must receive the moved/upsert delta');
    assert.equal(newMessage.sessionId, sessionB.sessionId);
    assert.equal(newMessage.corrective, false);
    assert.equal(newMessage.durabilityState, 'pending-journal');
    const movedEntry = newMessage.moved.find(entry => entry.logicalId === tabA.logicalId);
    assert.ok(movedEntry, 'new-session delta includes the moved entry');
    assert.equal(movedEntry.containerId, sessionB.sessionId);
    assert.ok(newMessage.upserts.some(node => node.logicalId === tabA.logicalId && node.sessionId === sessionB.sessionId));
    assert.ok(messages.every(message => message.windowId === 10 || message.windowId === 20));
    void tabB;
});

test('corrective committed events forward corrective:true across mapped delta types while ordinary events forward corrective:false', async () => {
    const harness = await createHarness();
    const { repo, bridge, messages, binding } = harness;
    const session = await createSession(repo, 'Corrective Source');
    const tab = await createTab(repo, session.sessionId, 'https://committed.test/', 'Committed');
    binding['10'] = session.sessionId;
    const dispatch = event => {
        messages.length = 0;
        bridge.handleDomainEvent({ sessionId: session.sessionId, ...event });
        return messages;
    };

    // Rollback corrective upsert restores an older committed revision; the bridge must forward the corrective flag and that older revision unchanged.
    const correctiveUpsert = dispatch({
        type: 'node-upsert',
        logicalId: tab.logicalId,
        revision: tab.revision,
        node: { ...tab, title: 'Restored Older', revision: tab.revision },
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveUpsert.length, 1);
    assert.equal(correctiveUpsert[0].corrective, true);
    assert.equal(correctiveUpsert[0].durabilityState, 'committed');
    assert.equal(correctiveUpsert[0].upserts.length, 1);
    assert.equal(correctiveUpsert[0].upserts[0].logicalId, tab.logicalId);
    assert.equal(correctiveUpsert[0].upserts[0].revision, tab.revision);
    assert.equal(correctiveUpsert[0].upserts[0].title, 'Restored Older');

    // Ordinary pending upsert without a corrective marker stays non-corrective and pending.
    const pendingUpsert = dispatch({
        type: 'node-upsert',
        logicalId: tab.logicalId,
        revision: tab.revision + 1,
        node: { ...tab, title: 'Pending Only', revision: tab.revision + 1 },
        durabilityState: 'pending-journal'
    });
    assert.equal(pendingUpsert.length, 1);
    assert.equal(pendingUpsert[0].corrective, false);
    assert.equal(pendingUpsert[0].durabilityState, 'pending-journal');
    assert.equal(pendingUpsert[0].upserts[0].title, 'Pending Only');

    // Omitted durability defaults to pending-journal while the absent corrective flag normalizes to false.
    const defaultedUpsert = dispatch({ type: 'node-upsert', logicalId: tab.logicalId, node: tab });
    assert.equal(defaultedUpsert.length, 1);
    assert.equal(defaultedUpsert[0].corrective, false);
    assert.equal(defaultedUpsert[0].durabilityState, 'pending-journal');

    // Committed non-corrective deltas (for example administrative import) remain distinguishable from rollback corrections.
    const committedNonCorrective = dispatch({
        type: 'session-meta',
        session: { ...session, name: 'Imported Session', logicalTabCount: 3 },
        durabilityState: 'committed'
    });
    assert.equal(committedNonCorrective.length, 1);
    assert.equal(committedNonCorrective[0].corrective, false);
    assert.equal(committedNonCorrective[0].durabilityState, 'committed');

    // Corrective node-delete, live-change, session-meta, active-changed, and node-move all carry corrective:true with committed durability.
    const correctiveDelete = dispatch({
        type: 'node-delete',
        logicalId: tab.logicalId,
        revision: tab.revision,
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveDelete.length, 1);
    assert.equal(correctiveDelete[0].corrective, true);
    assert.equal(correctiveDelete[0].durabilityState, 'committed');
    assert.deepEqual(correctiveDelete[0].deleted, [{ logicalId: tab.logicalId, revision: tab.revision }]);

    const correctiveLive = dispatch({
        type: 'live-change',
        logicalId: tab.logicalId,
        liveTabIds: [71, 72],
        revision: tab.revision,
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveLive.length, 1);
    assert.equal(correctiveLive[0].corrective, true);
    assert.equal(correctiveLive[0].durabilityState, 'committed');
    assert.deepEqual(correctiveLive[0].liveChanges, [{
        logicalId: tab.logicalId,
        liveTabIds: [71, 72],
        revision: tab.revision,
        windowId: 10
    }]);

    const correctiveMeta = dispatch({
        type: 'session-meta',
        session: { ...session, name: 'Restored Session', logicalTabCount: 1, revision: 1 },
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveMeta.length, 1);
    assert.equal(correctiveMeta[0].corrective, true);
    assert.equal(correctiveMeta[0].durabilityState, 'committed');
    assert.deepEqual(correctiveMeta[0].sessionMeta, {
        name: 'Restored Session',
        lastActiveLogicalId: session.lastActiveLogicalId ?? null,
        logicalTabCount: 1
    });

    const correctiveActive = dispatch({
        type: 'active-changed',
        activeLogicalId: tab.logicalId,
        session: { ...session, lastActiveLogicalId: tab.logicalId, revision: 2 },
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveActive.length, 1);
    assert.equal(correctiveActive[0].corrective, true);
    assert.equal(correctiveActive[0].durabilityState, 'committed');
    assert.equal(correctiveActive[0].activeLogicalId, tab.logicalId);
    assert.equal(correctiveActive[0].sessionMeta.lastActiveLogicalId, tab.logicalId);

    const correctiveMove = dispatch({
        type: 'node-move',
        logicalId: tab.logicalId,
        node: tab,
        revision: tab.revision,
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(correctiveMove.length, 1);
    assert.equal(correctiveMove[0].corrective, true);
    assert.equal(correctiveMove[0].durabilityState, 'committed');
    assert.equal(correctiveMove[0].moved.length, 1);
    assert.equal(correctiveMove[0].moved[0].logicalId, tab.logicalId);
});

test('cross-session move forwarding carries corrective:true and committed durability to both destination and source removal messages', async () => {
    const harness = await createHarness();
    const { repo, bridge, messages, binding } = harness;
    const source = await createSession(repo, 'Corrective Move Source');
    const destination = await createSession(repo, 'Corrective Move Destination');
    binding['10'] = source.sessionId;
    binding['20'] = destination.sessionId;
    const node = {
        logicalId: 'logical-moved-corrective',
        sessionId: destination.sessionId,
        kind: 'tab',
        containerId: destination.sessionId,
        label: 1000,
        revision: 1,
        url: 'https://corrective-move.test/',
        title: 'Corrective Move',
        createdAt: 1,
        updatedAt: 1
    };
    bridge.handleDomainEvent({
        type: 'node-move',
        sessionId: destination.sessionId,
        logicalId: node.logicalId,
        node,
        revision: node.revision,
        previousSessionId: source.sessionId,
        corrective: true,
        durabilityState: 'committed'
    });
    assert.equal(messages.length, 2);
    const sourceMessage = messages.find(message => message.windowId === 10);
    const destinationMessage = messages.find(message => message.windowId === 20);
    assert.ok(sourceMessage, 'source window must receive the removal delta');
    assert.ok(destinationMessage, 'destination window must receive the move delta');
    for (const message of [sourceMessage, destinationMessage]) {
        assert.equal(message.type, 'LOGICAL_NODES_CHANGED');
        assert.equal(message.corrective, true);
        assert.equal(message.durabilityState, 'committed');
    }
    assert.equal(sourceMessage.sessionId, source.sessionId);
    assert.equal(sourceMessage.crossSessionMoveOut, true);
    assert.deepEqual(sourceMessage.deleted, [{ logicalId: node.logicalId, revision: node.revision }]);
    assert.deepEqual(sourceMessage.moved, []);
    assert.deepEqual(sourceMessage.upserts, []);
    assert.equal(destinationMessage.sessionId, destination.sessionId);
    assert.equal(destinationMessage.moved[0].logicalId, node.logicalId);
    assert.equal(destinationMessage.upserts[0].logicalId, node.logicalId);
});

test('event bridge forwards committed corrective deltas emitted by real repository journal-failure rollback', async () => {
    const harness = await createHarness();
    const { driver, repo, bridge, messages, binding } = harness;
    const session = await createSession(repo, 'Rollback Session');
    const tab = await createTab(repo, session.sessionId, 'https://rolled-back.test/', 'Committed Title');
    const attachReceipt = await repo.attachLive({
        nativeTabId: 701,
        windowId: 10,
        url: 'https://rolled-back.test/',
        title: 'Committed Title',
        index: 0
    }, tab.logicalId);
    await attachReceipt.materialized;
    await repo.materializePending();
    binding['10'] = session.sessionId;
    bridge.start();
    messages.length = 0;

    driver.failNextTransaction('injected journal failure for bridge rollback test', info => info.mode === 'readwrite' && info.storeNames.includes('opJournal'));
    await assert.rejects(
        () => repo.applyExternalTabMetadata(tab.logicalId, { title: 'Uncommitted Title', url: 'https://uncommitted.test/' }),
        /injected journal failure for bridge rollback test/
    );

    // The optimistic delta delivered before the failure stays pending and non-corrective; recovery then emits committed corrective deltas.
    const pendingMessage = messages.find(message => message.upserts.some(node => node.logicalId === tab.logicalId && node.title === 'Uncommitted Title'));
    assert.ok(pendingMessage, 'optimistic pending node-upsert delta must have been delivered to the bound window');
    assert.equal(pendingMessage.windowId, 10);
    assert.equal(pendingMessage.corrective, false);
    assert.equal(pendingMessage.durabilityState, 'pending-journal');

    const correctiveMessages = messages.filter(message => message.corrective === true);
    assert.ok(correctiveMessages.length >= 2, 'rollback recovery must emit corrective node and live deltas');
    assert.ok(correctiveMessages.every(message => message.windowId === 10 && message.sessionId === session.sessionId));
    assert.ok(correctiveMessages.every(message => message.durabilityState === 'committed'));
    const correctiveNode = correctiveMessages.find(message => message.upserts.some(node => node.logicalId === tab.logicalId));
    assert.ok(correctiveNode, 'rollback corrective node-upsert must reach the bound window');
    const restoredNode = correctiveNode.upserts.find(node => node.logicalId === tab.logicalId);
    assert.equal(restoredNode.title, 'Committed Title');
    assert.equal(restoredNode.url, 'https://rolled-back.test/');
    assert.equal(restoredNode.revision, tab.revision, 'corrective upsert carries the older committed revision');
    const correctiveLive = correctiveMessages.find(message => message.liveChanges.some(entry => entry.logicalId === tab.logicalId));
    assert.ok(correctiveLive, 'rollback corrective live-change must reach the bound window');
    assert.ok(correctiveLive.liveChanges.some(entry => entry.logicalId === tab.logicalId && entry.liveTabIds.includes(701)));
    bridge.stop();
});

test('GET_CONTAINER_PAGE prev initial page includes a node labeled Number.MAX_SAFE_INTEGER', async () => {
    const harness = await createHarness({ maxPageSize: 5 });
    const { driver, repo, bridge } = harness;
    const session = await createSession(repo, 'Max Label');
    const normal = await createTab(repo, session.sessionId, 'https://normal-label.test/', 'Normal Label');
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', {
            logicalId: 'max-label-node',
            sessionId: session.sessionId,
            kind: 'tab',
            containerId: session.sessionId,
            label: Number.MAX_SAFE_INTEGER,
            revision: 1,
            url: 'https://max-label.test/',
            title: 'Max Label',
            createdAt: 1,
            updatedAt: 1
        });
    });
    const sessionRecord = await driver.read('sessions', session.sessionId);
    await driver.runTransaction(['sessions'], 'readwrite', tx => {
        tx.put('sessions', { ...sessionRecord, rootItemCount: 2, logicalTabCount: 2 });
    });
    await repo.reloadCacheFromStore();
    const lastPage = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: session.sessionId,
        containerId: session.sessionId,
        direction: 'prev',
        limit: 1
    });
    assert.deepEqual(lastPage.items.map(item => item.logicalId), ['max-label-node']);
    assert.equal(lastPage.items[0].label, Number.MAX_SAFE_INTEGER);
    assert.equal(lastPage.childCount, 2);
    assert.equal(lastPage.hasMoreBefore, true);
    assert.equal(lastPage.hasMoreAfter, false);
    const allPage = await bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: session.sessionId,
        containerId: session.sessionId,
        direction: 'prev',
        limit: 5
    });
    assert.deepEqual(allPage.items.map(item => item.logicalId), [normal.logicalId, 'max-label-node']);
    assert.equal(allPage.hasMoreBefore, false);
    assert.equal(allPage.hasMoreAfter, false);
});

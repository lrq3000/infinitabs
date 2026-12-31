// Regressions for the committed sidebar refresh contract: complete commit-boundary delta projection,
// flat-group auto-delete on last-tab deletion and batch delivery through SessionEventBridge.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { SessionEventBridge } from '../../src/core/session-event-bridge.js';
import { SidebarSessionView } from '../../src/sidebar-session-view.js';
import { buildSessionImportPlan } from '../../src/core/bookmark-importer.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

const createUuidFactory = (prefix = 'sr') => {
    let counter = 0;
    return () => `${prefix}-${++counter}`;
};

const createClock = (start = 1000) => {
    let now = start;
    return () => ++now;
};

const createHarness = async () => {
    const driver = new MemoryLogicalDriver();
    const repo = new LogicalRepository({
        store: driver,
        cacheSize: 64,
        createUuid: createUuidFactory(),
        clock: createClock()
    });
    await repo.init();
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    return { driver, repo, events };
};

const createSession = async (repo, name) => {
    const receipt = await repo.createSession({ name });
    await receipt.materialized;
    return receipt.value;
};

const createGroup = async (repo, sessionId, name, containerId = sessionId) => {
    const receipt = await repo.createGroup({ sessionId, containerId, name, color: 'blue' });
    await receipt.materialized;
    return receipt.value;
};

const createTab = async (repo, sessionId, containerId, title) => {
    const receipt = await repo.createTab({
        sessionId,
        containerId,
        url: `https://${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.test/`,
        title
    });
    await receipt.materialized;
    return receipt.value;
};

const createBridgeHarness = async () => {
    const harness = await createHarness();
    const messages = [];
    const binding = {};
    const bridge = new SessionEventBridge({
        repository: harness.repo,
        getWindowToSession: () => ({ ...binding }),
        sendMessage: async message => { messages.push(structuredClone(message)); }
    });
    return { ...harness, bridge, messages, binding };
};

test('committed projection includes ancestor group counter upserts once and never upserts deleted nodes', async () => {
    const { repo, events } = await createHarness();
    const session = await createSession(repo, 'Projection');
    const group = await createGroup(repo, session.sessionId, 'Reading');
    const first = await createTab(repo, session.sessionId, group.logicalId, 'First');
    const second = await createTab(repo, session.sessionId, group.logicalId, 'Second');
    const groupBefore = await repo.getNode(group.logicalId);

    // Creating a child inside a flat group emits the child plus the group's counter update in the same commit batch.
    events.length = 0;
    const third = await createTab(repo, session.sessionId, group.logicalId, 'Third');
    const createBatch = events.filter(event => event.actionSeq !== undefined);
    assert.ok(createBatch.length >= 3);
    assert.equal(new Set(createBatch.map(event => event.actionSeq)).size, 1, 'one committed action = one batch sequence');
    const createdGroupUpserts = createBatch.filter(event => event.type === 'node-upsert' && event.logicalId === group.logicalId);
    assert.equal(createdGroupUpserts.length, 1, 'ancestor group counter upsert emitted exactly once');
    assert.equal(createdGroupUpserts[0].node.childCount, 3);
    assert.equal(createdGroupUpserts[0].node.logicalTabCount, 3);
    assert.equal(createdGroupUpserts[0].revision, groupBefore.revision, 'counter maintenance does not bump group revision');

    // Deleting a group child emits the delete plus a single updated ancestor group upsert, never an upsert for the deleted child.
    events.length = 0;
    await repo.deleteNodes([third.logicalId]);
    const deleteBatch = events.filter(event => event.actionSeq !== undefined);
    assert.equal(new Set(deleteBatch.map(event => event.actionSeq)).size, 1);
    const deletes = deleteBatch.filter(event => event.type === 'node-delete');
    assert.deepEqual(deletes.map(event => event.logicalId), [third.logicalId]);
    assert.equal(deleteBatch.some(event => event.type === 'node-upsert' && event.logicalId === third.logicalId), false,
        'deleted node must never be upserted in the same plan');
    const groupUpserts = deleteBatch.filter(event => event.type === 'node-upsert' && event.logicalId === group.logicalId);
    assert.equal(groupUpserts.length, 1);
    assert.equal(groupUpserts[0].node.childCount, 2);
    assert.equal(groupUpserts[0].node.logicalTabCount, 2);
    const sessionMeta = deleteBatch.filter(event => event.type === 'session-meta' && event.sessionId === session.sessionId);
    assert.equal(sessionMeta.length, 1);
    assert.equal(sessionMeta[0].session.logicalTabCount, 2);

    // Move between two flat groups updates both parent counters without duplicating the moved node's move event.
    const other = await createGroup(repo, session.sessionId, 'Other');
    events.length = 0;
    await repo.moveNodes([first.logicalId], other.logicalId, { endOfContainer: true });
    const moveBatch = events.filter(event => event.actionSeq !== undefined);
    const moves = moveBatch.filter(event => event.type === 'node-move');
    assert.equal(moves.length, 1);
    assert.equal(moves[0].logicalId, first.logicalId);
    assert.equal(moveBatch.some(event => event.type === 'node-upsert' && event.logicalId === first.logicalId), false,
        'same-session move emits its move event without a duplicate node upsert');
    const movedSourceUpsert = moveBatch.filter(event => event.type === 'node-upsert' && event.logicalId === group.logicalId);
    const movedTargetUpsert = moveBatch.filter(event => event.type === 'node-upsert' && event.logicalId === other.logicalId);
    assert.equal(movedSourceUpsert.length, 1);
    assert.equal(movedSourceUpsert[0].node.childCount, 1);
    assert.equal(movedTargetUpsert.length, 1);
    assert.equal(movedTargetUpsert[0].node.childCount, 1);
    void second;
});

test('cross-session move projects both parent group counter upserts alongside one move and both session metas', async () => {
    const { repo, events } = await createHarness();
    const sourceSession = await createSession(repo, 'Source');
    const targetSession = await createSession(repo, 'Target');
    const sourceGroup = await createGroup(repo, sourceSession.sessionId, 'Source Group');
    const targetGroup = await createGroup(repo, targetSession.sessionId, 'Target Group');
    const tab = await createTab(repo, sourceSession.sessionId, sourceGroup.logicalId, 'Migrating');

    events.length = 0;
    await repo.moveNodes([tab.logicalId], targetGroup.logicalId, { endOfContainer: true });
    const batch = events.filter(event => event.actionSeq !== undefined);
    assert.equal(new Set(batch.map(event => event.actionSeq)).size, 1);
    const move = batch.filter(event => event.type === 'node-move');
    assert.equal(move.length, 1);
    assert.equal(move[0].sessionId, targetSession.sessionId);
    assert.equal(move[0].previousSessionId, sourceSession.sessionId);
    assert.equal(batch.some(event => event.type === 'node-upsert' && event.logicalId === tab.logicalId), false);
    const sourceGroupUpsert = batch.filter(event => event.type === 'node-upsert' && event.logicalId === sourceGroup.logicalId);
    const targetGroupUpsert = batch.filter(event => event.type === 'node-upsert' && event.logicalId === targetGroup.logicalId);
    assert.equal(sourceGroupUpsert.length, 1);
    assert.equal(sourceGroupUpsert[0].sessionId, sourceSession.sessionId);
    assert.equal(sourceGroupUpsert[0].node.childCount, 0);
    assert.equal(targetGroupUpsert.length, 1);
    assert.equal(targetGroupUpsert[0].sessionId, targetSession.sessionId);
    assert.equal(targetGroupUpsert[0].node.childCount, 1);
    assert.ok(batch.some(event => event.type === 'session-meta' && event.sessionId === sourceSession.sessionId));
    assert.ok(batch.some(event => event.type === 'session-meta' && event.sessionId === targetSession.sessionId));
});

test('deleting the last tab of a flat group auto-deletes the emptied group atomically and preserves non-empty groups', async () => {
    const { repo, driver } = await createHarness();
    const session = await createSession(repo, 'Auto Delete');
    const group = await createGroup(repo, session.sessionId, 'One Tab Group');
    const saved = await createTab(repo, session.sessionId, group.logicalId, 'Saved Only');
    const rootSibling = await createTab(repo, session.sessionId, session.sessionId, 'Root Sibling');

    // Deleting one child while another remains keeps the group and the saved-only neighbor.
    const survivingGroup = await createGroup(repo, session.sessionId, 'Mixed Group');
    const mountedSibling = await createTab(repo, session.sessionId, survivingGroup.logicalId, 'Mounted Sibling');
    const savedInner = await createTab(repo, session.sessionId, survivingGroup.logicalId, 'Saved Inner');
    await repo.deleteNodes([mountedSibling.logicalId]);
    assert.ok(await repo.getNode(survivingGroup.logicalId), 'group with a remaining child is preserved');
    assert.ok(await repo.getNode(savedInner.logicalId), 'saved-only child remains untouched');

    // Deleting the only child of a group removes group + child in the same committed transaction.
    const txStart = driver.transactionLog.length;
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    await repo.deleteNodes([saved.logicalId]);
    const writeTxs = driver.transactionLog.slice(txStart)
        .filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(writeTxs.length, 1, 'tab delete and emptied group auto-delete share one atomic transaction');
    assert.equal(await repo.getNode(saved.logicalId), null);
    assert.equal(await repo.getNode(group.logicalId), null, 'emptied flat group is auto-deleted');
    assert.ok(await repo.getNode(rootSibling.logicalId), 'unrelated root sibling preserved');
    const deletedIds = new Set(events.filter(event => event.type === 'node-delete').map(event => event.logicalId));
    assert.deepEqual(deletedIds, new Set([saved.logicalId, group.logicalId]));
    assert.equal(events.some(event => event.type === 'node-upsert' && event.logicalId === group.logicalId), false,
        'auto-deleted group is never upserted in the same commit');
    const storedSession = await repo.getSession(session.sessionId);
    assert.equal(storedSession.logicalTabCount, 2, 'root sibling and saved inner remain after deleting the saved tab');
    assert.equal(storedSession.rootItemCount, 2, 'root has the root sibling and the non-empty mixed group');

    // Moving the last child out does not auto-delete the emptied group.
    await repo.moveNodes([savedInner.logicalId], session.sessionId, { endOfContainer: true });
    assert.ok(await repo.getNode(survivingGroup.logicalId), 'move-out does not auto-delete a group');
    // Adding and deleting a saved-only child in the now-empty group auto-deletes it on the last tab deletion.
    const laterSaved = await createTab(repo, session.sessionId, survivingGroup.logicalId, 'Later Saved Only');
    await repo.deleteNodes([laterSaved.logicalId]);
    assert.equal(await repo.getNode(survivingGroup.logicalId), null);
    assert.ok(await repo.getNode(savedInner.logicalId));
    assert.ok(await repo.getNode(rootSibling.logicalId));
});

test('upward persisted group childCount drift leaves an emptied flat group alive until reconciliation', async () => {
    const { repo, driver } = await createHarness();
    const session = await createSession(repo, 'Upward Drift');
    const group = await createGroup(repo, session.sessionId, 'Upward Drift Group');
    const tab = await createTab(repo, session.sessionId, group.logicalId, 'Only Child');
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...group, childCount: 3, logicalTabCount: 3 });
    });
    await repo.reloadCacheFromStore();
    await repo.deleteNodes([tab.logicalId]);
    assert.equal(await repo.getNode(tab.logicalId), null, 'the last actual child tab is deleted');
    const emptiedGroup = await repo.getNode(group.logicalId);
    assert.ok(emptiedGroup, 'upward drift can leave an emptied flat group until counter reconciliation');
    assert.equal(emptiedGroup.childCount, 2, 'persisted counter decremented but remains positive');
});

test('GET_SESSION_META captures the token before a blocked native query so baseline replay applies a concurrent mutation', async () => {
    const { repo } = await createHarness();
    repo.setWorkerEpoch('epoch-race');
    const session = await createSession(repo, 'Original Name');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'Race Tab');
    void tab;
    const binding = { 77: session.sessionId };
    let releaseQuery;
    let signalQueryEntered;
    const queryEntered = new Promise(resolve => { signalQueryEntered = resolve; });
    const queryGate = new Promise(resolve => { releaseQuery = resolve; });
    let blockNextQuery = true;
    let view = null;
    const messages = [];
    const bridge = new SessionEventBridge({
        repository: repo,
        getWindowToSession: () => ({ ...binding }),
        sendMessage: async message => {
            messages.push(structuredClone(message));
            if (message.type === 'LOGICAL_NODES_CHANGED') view?.applyDelta(message);
        },
        chrome: {
            tabs: {
                query: async () => {
                    if (blockNextQuery) {
                        blockNextQuery = false;
                        signalQueryEntered();
                        await queryGate;
                    }
                    return [{ id: 501, active: true }];
                }
            }
        }
    });
    bridge.start();
    view = new SidebarSessionView({
        sendMessage: message => bridge.handleMessage(message),
        windowId: 77,
        pageSize: 100,
        maxCachedItems: 200,
        overscan: 20,
        rowHeight: 32
    });
    const tokenBefore = repo.getSessionSyncToken(session.sessionId);
    const loading = view.loadInitial();
    await queryEntered;
    const beforeMutation = repo.getSessionSyncToken(session.sessionId);
    const renamed = await repo.updateSessionMeta(session.sessionId, { name: 'Renamed During Meta Query' });
    await renamed.materialized;
    const tokenAfter = repo.getSessionSyncToken(session.sessionId);
    assert.equal(tokenAfter.sessionSeq, tokenBefore.sessionSeq + 1);
    assert.equal(beforeMutation.sessionSeq, tokenBefore.sessionSeq, 'token is still old while tabs.query is blocked');
    assert.ok(messages.some(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.sessionSeq === tokenAfter.sessionSeq), 'concurrent committed delta was broadcast during load');
    releaseQuery();
    const meta = await loading;
    assert.equal(meta.sessionId, session.sessionId);
    assert.equal(meta.name, 'Renamed During Meta Query', 'baseline token was captured before the blocked query and the newer delta replayed');
    assert.equal(view.getMeta().name, 'Renamed During Meta Query');
    assert.deepEqual(view.getSyncToken(), tokenAfter);
    bridge.stop();
});

test('auto-delete checks real remaining children when a persisted group counter drifted low', async () => {
    const { repo, driver } = await createHarness();
    const session = await createSession(repo, 'Drifted Counters');
    const group = await createGroup(repo, session.sessionId, 'Drifted Group');
    const tabs = [];
    for (const title of ['Drift One', 'Drift Two', 'Drift Three']) {
        tabs.push(await createTab(repo, session.sessionId, group.logicalId, title));
    }
    // Simulate a pre-existing counter drift (for example concurrent native group events): store says 1 child while 3 exist.
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...group, childCount: 1, logicalTabCount: 1 });
    });
    await repo.reloadCacheFromStore();

    // Sequential tab deletions must keep the group until its actual last child is removed, with no crash or orphan.
    await repo.deleteNodes([tabs[0].logicalId]);
    assert.ok(await repo.getNode(group.logicalId), 'drifted counter reaching zero must not delete a group with real remaining children');
    assert.equal(await repo.getNode(tabs[1].logicalId) !== null, true);
    await repo.deleteNodes([tabs[1].logicalId]);
    assert.ok(await repo.getNode(group.logicalId));
    await repo.deleteNodes([tabs[2].logicalId]);
    assert.equal(await repo.getNode(group.logicalId), null, 'group auto-deletes after its actual last child');

    // Group-subtree deletion must also survive the same drifted counter without failing partway through.
    const bulkSession = await createSession(repo, 'Drifted Bulk');
    const bulkGroup = await createGroup(repo, bulkSession.sessionId, 'Drifted Bulk Group');
    const bulkTabs = [];
    for (let index = 0; index < 8; index += 1) {
        bulkTabs.push(await createTab(repo, bulkSession.sessionId, bulkGroup.logicalId, `Bulk Drift ${index}`));
    }
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...bulkGroup, childCount: 2, logicalTabCount: 2 });
    });
    await repo.reloadCacheFromStore();
    await repo.deleteGroupIncludingChildren(bulkGroup.logicalId);
    assert.equal(await repo.getNode(bulkGroup.logicalId), null);
    for (const tab of bulkTabs) assert.equal(await repo.getNode(tab.logicalId), null);
});

test('deleting several tabs including the last children auto-deletes their emptied group once', async () => {
    const { repo } = await createHarness();
    const session = await createSession(repo, 'Batch Auto Delete');
    const group = await createGroup(repo, session.sessionId, 'Batch Group');
    const first = await createTab(repo, session.sessionId, group.logicalId, 'Batch First');
    const second = await createTab(repo, session.sessionId, group.logicalId, 'Batch Second');
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    await repo.deleteNodes([first.logicalId, second.logicalId]);
    assert.equal(await repo.getNode(group.logicalId), null);
    assert.equal(events.filter(event => event.type === 'node-delete' && event.logicalId === group.logicalId).length, 1);
    const stored = await repo.getSession(session.sessionId);
    assert.equal(stored.logicalTabCount, 0);
    assert.equal(stored.rootItemCount, 0);
});

test('SessionEventBridge coalesces one committed action into one complete delta per bound window', async () => {
    const { repo, bridge, messages, binding, events } = await createBridgeHarness();
    const session = await createSession(repo, 'Bridge Batch');
    const group = await createGroup(repo, session.sessionId, 'Bridge Group');
    const first = await createTab(repo, session.sessionId, group.logicalId, 'Bridge First');
    const second = await createTab(repo, session.sessionId, group.logicalId, 'Bridge Second');
    binding['41'] = session.sessionId;
    bridge.start();
    messages.length = 0;
    events.length = 0;

    await repo.deleteNodes([second.logicalId]);
    const actionEvents = events.filter(event => event.actionSeq !== undefined);
    assert.ok(actionEvents.length >= 3);
    assert.equal(messages.length, 1, 'one committed action produces one LOGICAL_NODES_CHANGED message for the bound window');
    const message = messages[0];
    assert.equal(message.type, 'LOGICAL_NODES_CHANGED');
    assert.equal(message.windowId, 41);
    assert.equal(message.sessionId, session.sessionId);
    assert.equal(message.durabilityState, 'committed');
    assert.equal(message.corrective, false);
    assert.deepEqual(message.deleted, [{ logicalId: second.logicalId, revision: 2 }]);
    assert.equal(message.upserts.length, 1);
    assert.equal(message.upserts[0].logicalId, group.logicalId);
    assert.equal(message.upserts[0].childCount, 1);
    assert.equal(message.upserts[0].logicalTabCount, 1);
    assert.equal(message.sessionMeta.logicalTabCount, 1);
    assert.equal(message.upserts.some(node => node.logicalId === second.logicalId), false);
    void first;
});

test('session sync tokens increment once per committed action per affected session with zero IDB reads', async () => {
    const { repo, driver, events } = await createHarness();
    repo.setWorkerEpoch('epoch-a');
    const source = await createSession(repo, 'Token Source');
    const target = await createSession(repo, 'Token Target');
    assert.deepEqual(repo.getSessionSyncToken(source.sessionId), { workerEpoch: 'epoch-a', sessionSeq: 1 });
    assert.deepEqual(repo.getSessionSyncToken(target.sessionId), { workerEpoch: 'epoch-a', sessionSeq: 1 });
    const tab = await createTab(repo, source.sessionId, source.sessionId, 'Token Tab');
    assert.deepEqual(repo.getSessionSyncToken(source.sessionId), { workerEpoch: 'epoch-a', sessionSeq: 2 });
    assert.equal(repo.getSessionSyncToken(target.sessionId).sessionSeq, 1, 'unaffected session sequence stays unchanged');

    const originalRead = driver.read.bind(driver);
    const originalReadAll = driver.readAll.bind(driver);
    let idbReads = 0;
    driver.read = async (...args) => { idbReads += 1; return originalRead(...args); };
    driver.readAll = async (...args) => { idbReads += 1; return originalReadAll(...args); };
    const beforeMoveSource = repo.getSessionSyncToken(source.sessionId);
    const beforeMoveTarget = repo.getSessionSyncToken(target.sessionId);
    assert.deepEqual(repo.getSessionSyncToken(source.sessionId), beforeMoveSource);
    assert.equal(idbReads, 0, 'token lookup is an O(1) in-memory map read with zero IDB access');

    events.length = 0;
    await repo.moveNodes([tab.logicalId], target.sessionId, { endOfContainer: true });
    const afterSource = repo.getSessionSyncToken(source.sessionId);
    const afterTarget = repo.getSessionSyncToken(target.sessionId);
    assert.equal(afterSource.sessionSeq, beforeMoveSource.sessionSeq + 1);
    assert.equal(afterTarget.sessionSeq, beforeMoveTarget.sessionSeq + 1);
    const actionEvents = events.filter(event => event.actionSeq !== undefined);
    assert.ok(actionEvents.length > 0);
    const moveEvent = actionEvents.find(event => event.type === 'node-move');
    assert.ok(moveEvent);
    assert.equal(moveEvent.workerEpoch, 'epoch-a');
    assert.equal(moveEvent.sessionSeq, afterTarget.sessionSeq);
    assert.equal(moveEvent.previousSessionSeq, afterSource.sessionSeq);
    const sourceMetaEvent = actionEvents.find(event => event.type === 'session-meta' && event.sessionId === source.sessionId);
    assert.equal(sourceMetaEvent.sessionSeq, afterSource.sessionSeq);
    const targetMetaEvent = actionEvents.find(event => event.type === 'session-meta' && event.sessionId === target.sessionId);
    assert.equal(targetMetaEvent.sessionSeq, afterTarget.sessionSeq);

    // A new worker epoch resets the in-memory sequence map without touching persisted records.
    repo.setWorkerEpoch('epoch-b');
    assert.deepEqual(repo.getSessionSyncToken(source.sessionId), { workerEpoch: 'epoch-b', sessionSeq: 0 });
});

test('GET_SESSION_SYNC returns the current window/session token via O(1) in-memory lookup with no IDB reads', async () => {
    const { repo, driver, bridge, binding } = await createBridgeHarness();
    repo.setWorkerEpoch('sync-epoch');
    const session = await createSession(repo, 'Sync Query');
    const tab = await createTab(repo, session.sessionId, session.sessionId, 'Sync Tab');
    void tab;
    binding['77'] = session.sessionId;
    const token = repo.getSessionSyncToken(session.sessionId);
    assert.deepEqual(token, { workerEpoch: 'sync-epoch', sessionSeq: 2 });
    const originalRead = driver.read.bind(driver);
    const originalReadAll = driver.readAll.bind(driver);
    let idbReads = 0;
    driver.read = async (...args) => { idbReads += 1; return originalRead(...args); };
    driver.readAll = async (...args) => { idbReads += 1; return originalReadAll(...args); };
    const reply = await bridge.handleMessage({ type: 'GET_SESSION_SYNC', windowId: 77 });
    assert.deepEqual(reply, { sessionId: session.sessionId, workerEpoch: 'sync-epoch', sessionSeq: 2 });
    assert.equal(idbReads, 0, 'GET_SESSION_SYNC must not touch IndexedDB');
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_SYNC', windowId: 999 }), null);
    assert.equal(await bridge.handleMessage({ type: 'GET_SESSION_SYNC', sessionId: session.sessionId }).then(value => value.workerEpoch), 'sync-epoch');
    const meta = await bridge.handleMessage({ type: 'GET_SESSION_META', windowId: 77 });
    assert.equal(meta.workerEpoch, 'sync-epoch');
    assert.equal(meta.sessionSeq, 2);
});

test('adaptive delivery keeps small group deletion direct and replaces large bulk deletion with O(1) invalidation', async () => {
    const { repo, bridge, messages, binding } = await createBridgeHarness();
    const smallSession = await createSession(repo, 'Small Bulk');
    const smallGroup = await createGroup(repo, smallSession.sessionId, 'Small Group');
    await createTab(repo, smallSession.sessionId, smallGroup.logicalId, 'Small One');
    await createTab(repo, smallSession.sessionId, smallGroup.logicalId, 'Small Two');
    binding['51'] = smallSession.sessionId;
    bridge.start();
    messages.length = 0;
    await repo.deleteGroupIncludingChildren(smallGroup.logicalId);
    assert.equal(messages.length, 1);
    assert.notEqual(messages[0].invalidation, true, 'small deletion keeps direct row deltas');
    assert.equal(messages[0].deleted.length, 3);
    assert.equal(messages[0].workerEpoch, repo.getSessionSyncToken(smallSession.sessionId).workerEpoch);
    assert.equal(messages[0].sessionSeq, repo.getSessionSyncToken(smallSession.sessionId).sessionSeq);

    const largeSession = await createSession(repo, 'Large Bulk');
    const largeGroup = await createGroup(repo, largeSession.sessionId, 'Large Group');
    for (let index = 0; index < 70; index += 1) {
        await createTab(repo, largeSession.sessionId, largeGroup.logicalId, `Large ${index}`);
    }
    binding['52'] = largeSession.sessionId;
    messages.length = 0;
    await repo.deleteGroupIncludingChildren(largeGroup.logicalId);
    assert.equal(messages.length, 1, 'large group deletion still publishes one message per bound window');
    const bulkMessage = messages[0];
    assert.equal(bulkMessage.invalidation, true);
    assert.deepEqual(bulkMessage.upserts, []);
    assert.deepEqual(bulkMessage.moved, []);
    assert.deepEqual(bulkMessage.deleted, []);
    assert.deepEqual(bulkMessage.liveChanges, []);
    assert.equal(bulkMessage.sessionId, largeSession.sessionId);
    assert.equal(bulkMessage.workerEpoch, repo.getSessionSyncToken(largeSession.sessionId).workerEpoch);
    assert.equal(bulkMessage.sessionSeq, repo.getSessionSyncToken(largeSession.sessionId).sessionSeq);
    assert.ok(JSON.stringify(bulkMessage).length < 1500, 'bulk invalidation payload is O(1)');

    // Large session deletion also collapses to one invalidation carrying sessionDeleted.
    const doomedSession = await createSession(repo, 'Doomed Large');
    const doomedGroup = await createGroup(repo, doomedSession.sessionId, 'Doomed Group');
    for (let index = 0; index < 70; index += 1) {
        await createTab(repo, doomedSession.sessionId, doomedGroup.logicalId, `Doomed ${index}`);
    }
    binding['53'] = doomedSession.sessionId;
    messages.length = 0;
    await repo.deleteSession(doomedSession.sessionId);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].invalidation, true);
    assert.equal(messages[0].sessionDeleted, true);
    assert.deepEqual(messages[0].deleted, []);
    assert.ok(JSON.stringify(messages[0]).length < 1500);

    // A small session deletion still carries sessionDeleted in a direct delta.
    const smallDoomed = await createSession(repo, 'Doomed Small');
    binding['54'] = smallDoomed.sessionId;
    messages.length = 0;
    await repo.deleteSession(smallDoomed.sessionId);
    assert.equal(messages.length, 1);
    assert.notEqual(messages[0].invalidation, true);
    assert.equal(messages[0].sessionDeleted, true);
});

test('admin bookmark import publishes one bounded invalidation for a large session without an N-message storm', async () => {
    const { repo, bridge, messages, binding } = await createBridgeHarness();
    const plan = buildSessionImportPlan({
        id: 'import-root',
        title: 'Large Import',
        children: Array.from({ length: 70 }, (_, index) => ({
            id: `import-bm-${index}`,
            title: `Imported ${index}`,
            url: `https://imported-refresh.test/${index}`
        }))
    }, { createUuid: createUuidFactory('imported') });
    const sessionId = plan.sessionPlan.sessionId;
    binding['61'] = sessionId;
    bridge.start();
    messages.length = 0;
    await repo.importBookmarkPlan(plan);
    assert.equal(messages.length, 1, 'admin import emits one coalesced delta per bound window instead of per-node messages');
    assert.equal(messages[0].invalidation, true);
    assert.deepEqual(messages[0].upserts, []);
    assert.equal(messages[0].sessionId, sessionId);
    assert.ok(JSON.stringify(messages[0]).length < 1500);
    assert.ok(repo.getSessionSyncToken(sessionId).sessionSeq >= 1);
});

test('SessionEventBridge sends HISTORY_UPDATED notifications for workspace history/favorites refreshes', async () => {
    const { bridge, messages } = await createBridgeHarness();
    assert.equal(typeof bridge.notifyHistoryUpdated, 'function');
    messages.length = 0;
    await bridge.notifyHistoryUpdated();
    assert.deepEqual(messages, [{ type: 'HISTORY_UPDATED' }]);
});

test('SessionEventBridge batch projects source-session group counter updates with crossSessionMoveOut', async () => {
    const { repo, bridge, messages, binding } = await createBridgeHarness();
    const source = await createSession(repo, 'Bridge Source');
    const target = await createSession(repo, 'Bridge Target');
    const sourceGroup = await createGroup(repo, source.sessionId, 'Source Group');
    const targetGroup = await createGroup(repo, target.sessionId, 'Target Group');
    const tab = await createTab(repo, source.sessionId, sourceGroup.logicalId, 'Bridge Migrator');
    binding['10'] = source.sessionId;
    binding['20'] = target.sessionId;
    bridge.start();
    messages.length = 0;

    await repo.moveNodes([tab.logicalId], targetGroup.logicalId, { endOfContainer: true });
    assert.equal(messages.length, 2, 'one coalesced delta for each affected session window');
    const sourceMessage = messages.find(message => message.windowId === 10);
    const targetMessage = messages.find(message => message.windowId === 20);
    assert.ok(sourceMessage && targetMessage);
    assert.equal(sourceMessage.sessionId, source.sessionId);
    assert.equal(sourceMessage.crossSessionMoveOut, true);
    assert.ok(sourceMessage.deleted.some(entry => entry.logicalId === tab.logicalId));
    const sourceGroupUpsert = sourceMessage.upserts.find(node => node.logicalId === sourceGroup.logicalId);
    assert.ok(sourceGroupUpsert);
    assert.equal(sourceGroupUpsert.childCount, 0);
    assert.equal(sourceMessage.sessionMeta.logicalTabCount, 0);
    assert.equal(targetMessage.sessionId, target.sessionId);
    assert.ok(targetMessage.moved.some(entry => entry.logicalId === tab.logicalId));
    assert.ok(targetMessage.upserts.some(node => node.logicalId === tab.logicalId));
    const targetGroupUpsert = targetMessage.upserts.find(node => node.logicalId === targetGroup.logicalId);
    assert.ok(targetGroupUpsert);
    assert.equal(targetGroupUpsert.childCount, 1);
    assert.equal(targetMessage.sessionMeta.logicalTabCount, 1);
});

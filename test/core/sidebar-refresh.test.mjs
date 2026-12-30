// Regressions for the committed sidebar refresh contract: complete commit-boundary delta projection,
// flat-group auto-delete on last-tab deletion and batch delivery through SessionEventBridge.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { SessionEventBridge } from '../../src/core/session-event-bridge.js';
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

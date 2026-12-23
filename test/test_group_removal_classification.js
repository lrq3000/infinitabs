// Repository-backed group deletion/native-ungroup/transfer regressions.
// Oracles assert stable logical ids, child preservation semantics from the core contract
// (`childrenBehavior: 'preserve-in-parent'`, `deleteGroupIncludingChildren` distinct), native
// tab/group effects, and zero bookmark API calls on ordinary group paths.
const assert = require('node:assert/strict');
const { GroupLifecycleFixture: Fixture } = require('./group_lifecycle_fixture.js');
const { GroupLifecycleSuite } = require('./group_lifecycle_suite.js');
const suite = new GroupLifecycleSuite('group removal', 6);

async function createLogicalGroupFor(f, windowId, tabs, { name = 'Saved group', color = 'blue' } = {}) {
    const nativeGroupId = await chrome.tabs.group({ tabIds: tabs.map(tab => tab.id) });
    await Fixture.until(async () => (await f.logical(tabs[0]))?.groupId, 'logical group created for native group');
    const session = await f.session(windowId);
    const logicalGroupId = (await f.logical(tabs[0])).groupId;
    const groupEntry = session.groups[logicalGroupId];
    assert.ok(groupEntry, 'logical group container exists');
    return { nativeGroupId, logicalGroupId, groupEntry };
}

async function addSavedChild(f, windowId, logicalGroupId, title, url) {
    const sessionId = f.sessions.get(windowId);
    const receipt = await f.runtime.repository.createTab({ sessionId, containerId: logicalGroupId, url, title });
    await receipt.materialized;
    return receipt.value;
}

async function main() {
    const f = await new Fixture().prepare(6);
    await f.start();
    f.mock.resetBookmarkCallCounts();

    await suite.check('DELETE_LOGICAL_GROUP deletes group and all descendant tabs, closing live native members', async () => {
        const sessionId = f.sessions.get(1);
        const A = await f.createTab(1, -1, { title: 'A', url: 'https://example.test/a', active: true });
        const B = await f.createTab(1, -1, { title: 'B', url: 'https://example.test/b' });
        const C = await f.createTab(1, -1, { title: 'C', url: 'https://example.test/c' });
        const D = await f.createTab(1, -1, { title: 'D', url: 'https://example.test/d' });
        await f.drain();
        const { nativeGroupId, logicalGroupId } = await createLogicalGroupFor(f, 1, [C, D], { name: 'Research', color: 'blue' });
        const saved = await addSavedChild(f, 1, logicalGroupId, 'Saved S', 'https://example.test/s');
        const before = await f.session(1);
        const ids = new Map(before.logicalTabs.map(tab => [tab.title, tab.logicalId]));
        const response = await f.send({ type: 'DELETE_LOGICAL_GROUP', windowId: 1, groupId: logicalGroupId });
        assert.equal(response.success, true, JSON.stringify(response));
        assert.equal(response.deleted, true);
        const after = await f.session(1);
        assert.equal(after.groups[logicalGroupId], undefined, 'group container removed');
        const remainingTitles = after.logicalTabs.map(tab => tab.title).sort();
        assert.deepEqual(remainingTitles, ['A', 'B'], 'all descendant tabs removed while unrelated tabs remain');
        const byTitle = new Map(after.logicalTabs.map(tab => [tab.title, tab]));
        assert.equal(byTitle.get('A').logicalId, ids.get('A'));
        assert.equal(byTitle.get('B').logicalId, ids.get('B'));
        const flat = await f.flatten(sessionId);
        for (const deletedId of [logicalGroupId, saved.logicalId, ids.get('C'), ids.get('D')]) {
            assert.equal(await f.runtime.repository.getNode(deletedId), null, `logical node ${deletedId} deleted`);
        }
        assert.ok(!flat.some(row => row.logicalId === saved.logicalId), 'saved-only child deleted with group');
        assert.equal(f.tabs.has(C.id), false, 'live C native tab closed');
        assert.equal(f.tabs.has(D.id), false, 'live D native tab closed');
        assert.ok(f.tabs.has(A.id) && f.tabs.has(B.id), 'unrelated native tabs remain');
        assert.equal((await f.runtime.repository.getNativeGroupLinks(1)).length, 0);
        void nativeGroupId;
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('DELETE_MOUNTED_TABS_IN_GROUP removes only live tabs and keeps saved-only children and group', async () => {
        const sessionId = f.sessions.get(2);
        const C = await f.createTab(2, -1, { title: 'Mounted C', url: 'https://example.test/mc', active: true });
        await f.drain();
        const { logicalGroupId } = await createLogicalGroupFor(f, 2, [C]);
        const saved = await addSavedChild(f, 2, logicalGroupId, 'Saved inside', 'https://example.test/saved-inside');
        const cLogicalId = (await f.logical(C)).logicalId;
        const response = await f.send({ type: 'DELETE_MOUNTED_TABS_IN_GROUP', windowId: 2, groupId: logicalGroupId });
        assert.equal(response.success, true, JSON.stringify(response));
        assert.ok((await f.session(2)).groups[logicalGroupId], 'group container remains');
        assert.equal(await f.runtime.repository.getNode(cLogicalId), null, 'mounted logical node deleted');
        assert.equal(f.tabs.has(C.id), false, 'mounted native tab closed');
        const savedRow = await f.runtime.repository.getNode(saved.logicalId);
        assert.ok(savedRow && savedRow.containerId === logicalGroupId, 'saved-only child remains in group');
        assert.equal((await f.logical(C)), undefined);
        const flat = await f.flatten(sessionId);
        assert.deepEqual(flat.filter(row => row.kind === 'tab').map(row => row.title), ['Saved inside']);
        assert.equal((await f.runtime.repository.getLiveLinksForWindow(2)).length, 0);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('native group removal preserves logical group and saved children', async () => {
        const sessionId = f.sessions.get(3);
        const C = await f.createTab(3, -1, { title: 'C', url: 'https://example.test/nc', active: true });
        await f.drain();
        const { logicalGroupId } = await createLogicalGroupFor(f, 3, [C]);
        const saved = await addSavedChild(f, 3, logicalGroupId, 'Saved child', 'https://example.test/saved-child');
        const cLogicalId = (await f.logical(C)).logicalId;
        await f.close(C.id, true); // native group removal event precedes/with tab removal
        await f.drain();
        const rows = await f.flatten(sessionId);
        const groupRow = rows.find(row => row.kind === 'group');
        assert.ok(groupRow && groupRow.logicalId === logicalGroupId, 'logical group container survives native group removal');
        const savedRow = rows.find(row => row.logicalId === saved.logicalId);
        assert.ok(savedRow && savedRow.containerId === logicalGroupId, 'saved child remains logically grouped');
        const cNode = await f.runtime.repository.getNode(cLogicalId);
        assert.ok(cNode, 'closed live tab keeps its logical record unmounted');
        assert.deepEqual((await f.logical(C) || {}).liveTabIds ?? [], []);
        assert.equal((await f.runtime.repository.getNativeGroupLinks(3)).length, 0, 'native link removed on group removal');
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('genuine native ungroup moves live tab to session root while saved child stays grouped', async () => {
        const sessionId = f.sessions.get(4);
        const C = await f.createTab(4, -1, { title: 'C', url: 'https://example.test/gu', active: true });
        await f.drain();
        const { logicalGroupId } = await createLogicalGroupFor(f, 4, [C]);
        const saved = await addSavedChild(f, 4, logicalGroupId, 'Saved G', 'https://example.test/saved-g');
        const cLogicalId = (await f.logical(C)).logicalId;
        // Native Ungroup: Chrome removes the group id and emits tabs.onUpdated groupId:-1 first.
        C.groupId = -1;
        await f.emit('tabs.onUpdated', C.id, { groupId: -1 }, structuredClone(C));
        await Fixture.until(async () => (await f.logical(C))?.groupId === null, 'ungrouped live tab moves to session root');
        const cRow = await f.logical(C);
        assert.equal(cRow.logicalId, cLogicalId, 'ungroup keeps stable logicalId');
        assert.equal(cRow.containerId, sessionId);
        const savedRow = await f.runtime.repository.getNode(saved.logicalId);
        assert.equal(savedRow.containerId, logicalGroupId, 'saved-only child stays in logical group');
        assert.ok((await f.session(4)).groups[logicalGroupId]);
        assert.equal((await chrome.tabs.get(C.id)).groupId, -1);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('transferring a live member to another native group keeps saved children in original group', async () => {
        const sessionId = f.sessions.get(5);
        const C = await f.createTab(5, -1, { title: 'C', url: 'https://example.test/tc', active: true });
        const D = await f.createTab(5, -1, { title: 'D', url: 'https://example.test/td' });
        await f.drain();
        const first = await createLogicalGroupFor(f, 5, [C], { name: 'Group One', color: 'blue' });
        const second = await createLogicalGroupFor(f, 5, [D], { name: 'Group Two', color: 'red' });
        const saved = await addSavedChild(f, 5, first.logicalGroupId, 'Saved One', 'https://example.test/saved-one');
        const cLogicalId = (await f.logical(C)).logicalId;
        // Native transfer to the second group.
        await chrome.tabs.group({ tabIds: [C.id], groupId: second.nativeGroupId });
        await Fixture.until(async () => (await f.logical(C))?.groupId === second.logicalGroupId, 'transferred tab joins second logical group');
        const cRow = await f.logical(C);
        assert.equal(cRow.logicalId, cLogicalId);
        assert.equal(cRow.containerId, second.logicalGroupId);
        assert.equal((await f.runtime.repository.getNode(saved.logicalId)).containerId, first.logicalGroupId);
        const rows = await f.flatten(sessionId);
        const groups = rows.filter(row => row.kind === 'group');
        assert.equal(groups.length, 2);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('deleting an empty logical group removes it without closing unrelated native tabs', async () => {
        const sessionId = f.sessions.get(6);
        const receipt = await f.runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Empty group', color: 'grey' });
        await receipt.materialized;
        const A = await f.createTab(6, -1, { title: 'Keep A', url: 'https://example.test/keep', active: true });
        await f.drain();
        const response = await f.send({ type: 'DELETE_LOGICAL_GROUP', windowId: 6, groupId: receipt.value.logicalId });
        assert.equal(response.success, true);
        assert.equal(await f.runtime.repository.getNode(receipt.value.logicalId), null);
        assert.deepEqual((await chrome.tabs.query({ windowId: 6 })).map(tab => tab.id), [A.id]);
        assert.deepEqual((await f.logical(A)).liveTabIds, [A.id]);
        assert.equal(f.bookmarkCallTotal(), 0);
    });
}

suite.run(main);

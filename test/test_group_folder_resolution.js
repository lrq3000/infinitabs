// Repository-backed native-group to logical-group resolution regressions.
// Logical group identity comes from nativeGroupLinks -> logical group node, never from bookmark
// folder titles or bookmark reads. Oracles assert one stable logical container per native group,
// metadata refresh, window scoping, concurrent creation single-flight and zero bookmark calls.
const assert = require('node:assert/strict');
const { GroupLifecycleFixture: Fixture } = require('./group_lifecycle_fixture.js');
const { GroupLifecycleSuite } = require('./group_lifecycle_suite.js');
const suite = new GroupLifecycleSuite('group resolution', 6);

async function waitLogicalGroup(f, windowId, tab) {
    return Fixture.until(async () => {
        const row = await f.logical(tab);
        return row && row.groupId ? row.groupId : null;
    }, 'logical group resolution for tab');
}

async function main() {
    const f = await new Fixture().prepare(4);
    await f.start();
    f.mock.resetBookmarkCallCounts();

    await suite.check('native grouping resolves one logical group container with native metadata and window-scoped link', async () => {
        const group = f.addGroup(1, 'Research', 'purple');
        const A = await f.createTab(1, -1, { title: 'A', url: 'https://example.test/ra', active: true });
        const B = await f.createTab(1, -1, { title: 'B', url: 'https://example.test/rb' });
        await chrome.tabs.group({ tabIds: [A.id, B.id], groupId: group.id });
        const logicalGroupId = await waitLogicalGroup(f, 1, A);
        const rowB = await Fixture.until(async () => {
            const row = await f.logical(B);
            return row && row.groupId === logicalGroupId ? row : null;
        }, 'second grouped tab resolves to the same logical group');
        const session = await f.session(1);
        const containers = Object.values(session.groups);
        assert.equal(containers.length, 1);
        assert.equal(containers[0].groupId, logicalGroupId);
        assert.equal(containers[0].name, 'Research');
        assert.equal(containers[0].color, 'purple');
        const links = await f.runtime.repository.getNativeGroupLinks(1);
        assert.equal(links.length, 1);
        assert.equal(links[0].nativeGroupId, group.id);
        assert.equal(links[0].logicalGroupId, logicalGroupId);
        assert.equal((await f.logical(A)).logicalId !== rowB.logicalId, true);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('native group metadata rename refreshes the same logical group without duplicates', async () => {
        const session = await f.session(1);
        const logicalGroupId = Object.keys(session.groups)[0];
        const group = f.groups.get(500) || [...f.groups.values()].find(entry => entry.windowId === 1);
        await chrome.tabGroups.update(group.id, { title: 'Renamed Research', color: 'green' });
        await Fixture.until(async () => {
            const current = (await f.session(1)).groups[logicalGroupId];
            return current && current.name === 'Renamed Research' && current.color === 'green';
        }, 'logical group metadata refreshed from native group update');
        const after = await f.session(1);
        assert.equal(Object.keys(after.groups).length, 1);
        assert.equal(after.groups[logicalGroupId].groupId, logicalGroupId, 'stable logical group id');
        await f.drain();
        assert.equal((await f.runtime.repository.getNativeGroupLinks(1)).length, 1);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('saved logical group with the same title is not merged by title guessing', async () => {
        const sessionId = f.sessions.get(2);
        const savedGroupReceipt = await f.runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Research', color: 'purple' });
        await savedGroupReceipt.materialized;
        const A = await f.createTab(2, -1, { title: 'A', url: 'https://example.test/sa', active: true });
        await f.drain();
        const nativeGroup = f.addGroup(2, 'Research', 'purple');
        await chrome.tabs.group({ tabIds: [A.id], groupId: nativeGroup.id });
        const resolved = await waitLogicalGroup(f, 2, A);
        assert.notEqual(resolved, savedGroupReceipt.value.logicalId, 'identity comes from nativeGroupLink, not matching titles');
        const session = await f.session(2);
        assert.ok(session.groups[resolved]);
        assert.ok(session.groups[savedGroupReceipt.value.logicalId], 'pre-existing saved logical group stays untouched');
        assert.equal(Object.keys(session.groups).length, 2);
        const links = await f.runtime.repository.getNativeGroupLinks(2);
        assert.equal(links.length, 1);
        assert.equal(links[0].logicalGroupId, resolved);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('concurrent native group creation and tab membership produce one logical group', async () => {
        const A = await f.createTab(3, -1, { title: 'A', url: 'https://example.test/ca', active: true });
        const B = await f.createTab(3, -1, { title: 'B', url: 'https://example.test/cb' });
        await f.drain();
        const group = f.addGroup(3, 'Concurrent', 'cyan');
        A.groupId = group.id;
        B.groupId = group.id;
        // Dispatch group creation event and both membership updates without awaiting in between.
        f.emit('tabGroups.onCreated', structuredClone(group));
        f.emit('tabs.onUpdated', A.id, { groupId: group.id }, { ...structuredClone(A), groupId: group.id });
        f.emit('tabs.onUpdated', B.id, { groupId: group.id }, { ...structuredClone(B), groupId: group.id });
        await f.drain();
        const idA = await waitLogicalGroup(f, 3, A);
        const idB = await waitLogicalGroup(f, 3, B);
        assert.equal(idA, idB, 'both tabs resolve to one logical group');
        const session = await f.session(3);
        assert.equal(Object.keys(session.groups).length, 1);
        assert.equal((await f.runtime.repository.getNativeGroupLinks(3)).length, 1);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('MOVE_LOGICAL_TABS into a native-mapped group reuses its native group and saved children', async () => {
        const group = f.addGroup(4, 'Destination', 'blue');
        const C = await f.createTab(4, -1, { title: 'C', url: 'https://example.test/dc', active: true });
        const Z = await f.createTab(4, -1, { title: 'Z', url: 'https://example.test/dz' });
        await f.drain();
        await chrome.tabs.group({ tabIds: [C.id], groupId: group.id });
        const logicalGroupId = await waitLogicalGroup(f, 4, C);
        const sessionId = f.sessions.get(4);
        // Saved-only child inside logical group must survive later moves.
        const savedReceipt = await f.runtime.repository.createTab({ sessionId, containerId: logicalGroupId, url: 'https://example.test/saved-d', title: 'Saved D' });
        await savedReceipt.materialized;
        // Move live unmapped tab Z into the group logically: runtime reuses the existing native group id.
        const response = await f.send({
            type: 'MOVE_LOGICAL_TABS',
            windowId: 4,
            logicalIds: [(await f.logical(Z)).logicalId],
            targetLogicalId: logicalGroupId,
            position: 'inside'
        });
        assert.equal(response.success, true, JSON.stringify(response));
        const zRow = await f.logical(Z);
        assert.equal(zRow.containerId, logicalGroupId);
        assert.equal((await chrome.tabs.get(Z.id)).groupId, group.id, 'existing native group reused');
        assert.equal((await f.runtime.repository.getNativeGroupLinks(4)).length, 1);
        assert.equal((await f.runtime.repository.getNode(savedReceipt.value.logicalId)).containerId, logicalGroupId);
        assert.equal((await chrome.tabs.get(C.id)).groupId, group.id);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('native groups in separate windows map to distinct logical groups', async () => {
        const groupOne = f.addGroup(1, 'Shared', 'red');
        const D1 = await f.createTab(1, -1, { title: 'D1', url: 'https://example.test/d1', active: true });
        await f.drain();
        const groupTwo = f.addGroup(2, 'Shared', 'red');
        const D2 = await f.createTab(2, -1, { title: 'D2', url: 'https://example.test/d2', active: true });
        await f.drain();
        await chrome.tabs.group({ tabIds: [D1.id], groupId: groupOne.id });
        await chrome.tabs.group({ tabIds: [D2.id], groupId: groupTwo.id });
        const id1 = await waitLogicalGroup(f, 1, D1);
        const id2 = await waitLogicalGroup(f, 2, D2);
        assert.notEqual(id1, id2, 'native group links are window-scoped');
        const links1 = await f.runtime.repository.getNativeGroupLinks(1);
        const links2 = await f.runtime.repository.getNativeGroupLinks(2);
        assert.ok(links1.some(link => link.nativeGroupId === groupOne.id && link.logicalGroupId === id1));
        assert.ok(links2.some(link => link.nativeGroupId === groupTwo.id && link.logicalGroupId === id2));
        assert.equal(f.bookmarkCallTotal(), 0);
    });
}

suite.run(main);

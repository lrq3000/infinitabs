// Repository-backed MOVE_LOGICAL_TABS group feedback regressions. Native group/move events
// from programmatic moves are suppressed through LiveTabSync ownership; oracles assert stable
// logical ids, logical container/order agreement, native membership/order, release of ownership
// after native failures, and zero bookmark API calls on ordinary movement paths.
const assert = require('node:assert/strict');
const { GroupLifecycleFixture: Fixture } = require('./group_lifecycle_fixture.js');
const { GroupLifecycleSuite } = require('./group_lifecycle_suite.js');

const suite = new GroupLifecycleSuite('move group feedback', 7);

async function logicalRows(f, windowId) {
    return f.flattenWindow(windowId);
}

async function tabLogicalId(f, tab) {
    const row = await f.logical(tab);
    assert.ok(row, `native tab ${tab.id} has a logical record`);
    return row.logicalId;
}

async function rootOrder(f, windowId) {
    const sessionId = f.sessions.get(windowId);
    const session = await f.session(windowId);
    // Build flat DFS order from legacy session snapshot's logical containers.
    const byContainer = new Map();
    for (const tab of session.logicalTabs) {
        const key = tab.groupId || sessionId;
        if (!byContainer.has(key)) byContainer.set(key, []);
        byContainer.get(key).push(tab.title);
    }
    const rootPage = await f.runtime.repository.getContainerPage(sessionId, { limit: 100 });
    const order = [];
    for (const item of rootPage.items) {
        if (item.kind === 'group') order.push(...(byContainer.get(item.logicalId) || []));
        else order.push(item.title);
    }
    return order;
}

async function main() {
    const f = await new Fixture().prepare(7);
    await f.start();
    f.mock.resetBookmarkCallCounts();

    await suite.check('multiselect MOVE_LOGICAL_TABS into existing native group keeps stable logical ids and native membership', async () => {
        const A = await f.createTab(1, -1, { title: 'A', url: 'https://example.test/a', active: true });
        const B = await f.createTab(1, -1, { title: 'B', url: 'https://example.test/b' });
        const C = await f.createTab(1, -1, { title: 'C', url: 'https://example.test/c' });
        const D = await f.createTab(1, -1, { title: 'D', url: 'https://example.test/d' });
        const nativeGroupId = await chrome.tabs.group({ tabIds: [C.id, D.id] });
        await Fixture.until(async () => Object.keys((await f.session(1)).groups).length === 1, 'logical group container created');
        const beforeSession = await f.session(1);
        const idsBefore = new Map(beforeSession.logicalTabs.map(tab => [tab.title, tab.logicalId]));
        const groupLogicalId = Object.values(beforeSession.groups)[0].groupId;
        const response = await f.send({
            type: 'MOVE_LOGICAL_TABS',
            windowId: 1,
            logicalIds: [idsBefore.get('A'), idsBefore.get('B')],
            targetLogicalId: groupLogicalId,
            position: 'inside'
        });
        assert.equal(response.success, true, JSON.stringify(response));
        const after = await f.session(1);
        for (const tab of after.logicalTabs) {
            assert.equal(tab.logicalId, idsBefore.get(tab.title), `stable logicalId for ${tab.title}`);
            assert.equal(tab.groupId, groupLogicalId, `${tab.title} moved into logical group`);
        }
        assert.deepEqual(await rootOrder(f, 1), ['C', 'D', 'A', 'B']);
        const native = (await chrome.tabs.query({ windowId: 1 })).sort((a, b) => a.index - b.index);
        assert.deepEqual(native.map(tab => tab.title), ['C', 'D', 'A', 'B'], 'native order follows logical block');
        assert.ok(native.every(tab => tab.groupId === nativeGroupId), 'all moved tabs remain in existing native group');
        assert.equal(nativeGroupId, (await f.runtime.repository.getNativeGroupLinks(1))[0].nativeGroupId);
        assert.equal(Object.keys((await f.session(1)).groups).length, 1, 'no duplicate logical group created by native feedback');
        assert.equal(f.bookmarkCallTotal(), 0);
        f.tabsForCase = { A, B, C, D, nativeGroupId, groupLogicalId };
    });

    await suite.check('moving selected tabs out of group ungroups native tabs and preserves logical identities', async () => {
        const { A, C, D, nativeGroupId, groupLogicalId } = f.tabsForCase;
        const ids = new Map((await f.session(1)).logicalTabs.map(tab => [tab.title, tab.logicalId]));
        const response = await f.send({
            type: 'MOVE_LOGICAL_TABS',
            windowId: 1,
            logicalIds: [ids.get('C'), ids.get('D')],
            targetLogicalId: groupLogicalId,
            position: 'before'
        });
        assert.equal(response.success, true, JSON.stringify(response));
        const after = await f.session(1);
        for (const tab of after.logicalTabs) assert.equal(tab.logicalId, ids.get(tab.title));
        const byTitle = new Map(after.logicalTabs.map(tab => [tab.title, tab]));
        assert.equal(byTitle.get('C').groupId, null);
        assert.equal(byTitle.get('D').groupId, null);
        assert.equal(byTitle.get('A').groupId, groupLogicalId);
        assert.deepEqual(await rootOrder(f, 1), ['C', 'D', 'A', 'B']);
        const native = (await chrome.tabs.query({ windowId: 1 })).sort((a, b) => a.index - b.index);
        assert.equal(native.find(tab => tab.id === C.id).groupId, -1, 'C ungrouped natively');
        assert.equal(native.find(tab => tab.id === D.id).groupId, -1, 'D ungrouped natively');
        assert.equal(native.find(tab => tab.id === A.id).groupId, nativeGroupId);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('moving an unmounted saved-only logical tab respects order without affecting live links', async () => {
        const sessionId = f.sessions.get(2);
        const S1 = await f.runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://example.test/s1', title: 'S1' });
        await S1.materialized;
        const S2 = await f.runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://example.test/s2', title: 'S2' });
        await S2.materialized;
        const L = await f.createTab(2, -1, { title: 'Live', url: 'https://example.test/live', active: true });
        await f.drain();
        const liveLogical = await tabLogicalId(f, L);
        const response = await f.send({
            type: 'MOVE_LOGICAL_TABS',
            windowId: 2,
            logicalIds: [S2.value.logicalId],
            targetLogicalId: S1.value.logicalId,
            position: 'before'
        });
        assert.equal(response.success, true, JSON.stringify(response));
        assert.deepEqual(await rootOrder(f, 2), ['S2', 'S1', 'Live']);
        const liveRow = await f.logical(L);
        assert.equal(liveRow.logicalId, liveLogical);
        assert.deepEqual(liveRow.liveTabIds, [L.id], 'live link unchanged by saved-only move');
        assert.equal((await chrome.tabs.query({ windowId: 2 })).length, 1, 'no native tab created for unmounted saved move');
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('overlapping public moves serialize and release ownership', async () => {
        const A = await f.createTab(3, -1, { title: 'A', url: 'https://example.test/oa', active: true });
        const B = await f.createTab(3, -1, { title: 'B', url: 'https://example.test/ob' });
        const C = await f.createTab(3, -1, { title: 'C', url: 'https://example.test/oc' });
        await f.drain();
        const ids = new Map((await f.session(3)).logicalTabs.map(tab => [tab.title, tab.logicalId]));
        const entered = Fixture.gate();
        const release = Fixture.gate();
        let held = false;
        f.hooks.move = async () => {
            if (!held) {
                held = true;
                entered.release();
                await release.promise;
            }
        };
        const first = f.send({ type: 'MOVE_LOGICAL_TABS', windowId: 3, logicalIds: [ids.get('A')], targetLogicalId: ids.get('C'), position: 'after' });
        await entered.promise;
        const second = f.send({ type: 'MOVE_LOGICAL_TABS', windowId: 3, logicalIds: [ids.get('B')], targetLogicalId: ids.get('A'), position: 'before' });
        let secondSettled = false;
        second.then(() => { secondSettled = true; });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(secondSettled, false, 'second public move waits behind the first');
        release.release();
        const [r1, r2] = await Promise.all([first, second]);
        assert.equal(r1.success, true, JSON.stringify(r1));
        assert.equal(r2.success, true, JSON.stringify(r2));
        f.hooks.move = null;
        const after = await f.session(3);
        const afterById = new Map(after.logicalTabs.map(tab => [tab.logicalId, tab]));
        for (const id of ids.values()) assert.ok(afterById.has(id));
        assert.deepEqual(await rootOrder(f, 3), ['C', 'B', 'A']);
        const native = (await chrome.tabs.query({ windowId: 3 })).sort((a, b) => a.index - b.index);
        assert.deepEqual(native.map(tab => tab.title), ['C', 'B', 'A']);
        // A later native ungroup works normally, proving ownership did not leak.
        await chrome.tabs.ungroup([A.id]);
        assert.equal((await chrome.tabs.get(A.id)).groupId, -1);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('native ungroup failure logs failure with affected native tab ids and keeps logical move', async () => {
        const group = f.addGroup(4, 'Dest', 'blue');
        const rootAnchor = await f.createTab(4, -1, { title: 'Anchor', url: 'https://example.test/anchor', active: true });
        const X = await f.createTab(4, -1, { title: 'X', url: 'https://example.test/x' });
        const Y = await f.createTab(4, -1, { title: 'Y', url: 'https://example.test/y' });
        await f.drain();
        // Group X and Y into an existing native group through the native event path.
        await chrome.tabs.group({ tabIds: [X.id, Y.id], groupId: group.id });
        await Fixture.until(async () => (await f.session(4)).logicalTabs.some(tab => tab.title === 'X' && tab.groupId), 'logical group mapped for X');
        const session = await f.session(4);
        const ids = new Map(session.logicalTabs.map(tab => [tab.title, tab.logicalId]));
        const logicalGroupId = session.logicalTabs.find(tab => tab.title === 'X').groupId;
        const failure = new Error('Injected native ungroup failure');
        f.hooks.ungroup = async () => { throw failure; };
        f.logs.length = 0;
        let response;
        try {
            response = await f.send({
                type: 'MOVE_LOGICAL_TABS',
                windowId: 4,
                logicalIds: [ids.get('X')],
                targetLogicalId: ids.get('Anchor'),
                position: 'after'
            });
        } finally {
            f.hooks.ungroup = null;
        }
        assert.equal(response.success, true, JSON.stringify(response));
        const after = await f.session(4);
        const movedX = after.logicalTabs.find(tab => tab.title === 'X');
        assert.equal(movedX.logicalId, ids.get('X'));
        assert.equal(movedX.groupId, null, 'logical move completes even when native ungroup fails');
        const logged = f.logs.find(([level, ...args]) => level === 'warn' && args.includes(failure));
        assert.ok(logged, 'ungroup failure is logged');
        const affected = logged.slice(2).find(value => Array.isArray(value));
        assert.ok(affected && affected.includes(X.id), `diagnostic includes affected native tab id: ${JSON.stringify(logged)}`);
        assert.equal(f.bookmarkCallTotal(), 0);
        void logicalGroupId; void rootAnchor; void Y;
    });

    await suite.check('failed native group creation leaves valid logical placement and logs affected ids', async () => {
        const X = await f.createTab(5, -1, { title: 'X', url: 'https://example.test/gx', active: true });
        await f.drain();
        const sessionId = f.sessions.get(5);
        const groupReceipt = await f.runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'New Group', color: 'red' });
        await groupReceipt.materialized;
        const failure = new Error('Injected native group failure');
        f.hooks.group = async () => { throw failure; };
        f.logs.length = 0;
        let response;
        try {
            response = await f.send({
                type: 'MOVE_LOGICAL_TABS',
                windowId: 5,
                logicalIds: [(await f.logical(X)).logicalId],
                targetLogicalId: groupReceipt.value.logicalId,
                position: 'inside'
            });
        } finally {
            f.hooks.group = null;
        }
        assert.equal(response.success, true, JSON.stringify(response));
        const row = await f.logical(X);
        assert.equal(row.containerId, groupReceipt.value.logicalId, 'logical node moved into group even though native group creation failed');
        const logged = f.logs.find(([level, ...args]) => level === 'warn' && args.includes(failure));
        assert.ok(logged, 'native group failure is logged');
        const affected = logged.slice(2).find(value => Array.isArray(value));
        assert.ok(affected && affected.includes(X.id), `diagnostic includes tab ids: ${JSON.stringify(logged)}`);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('existing native group metadata feedback does not duplicate logical group containers', async () => {
        // Reuse window 1's native group state established earlier and confirm exactly one logical group remains.
        const session = await f.session(1);
        assert.equal(Object.keys(session.groups).length, 1);
        const nativeLinks = await f.runtime.repository.getNativeGroupLinks(1);
        assert.equal(nativeLinks.length, 1);
        assert.equal(nativeLinks[0].logicalGroupId, Object.keys(session.groups)[0]);
        assert.equal(f.bookmarkCallTotal(), 0, 'group movement and feedback paths made zero bookmark API calls');
    });
}

suite.run(main);

// Consolidated PR38/PR75 movement regression through the public message boundary, adapted to
// the IndexedDB-primary runtime. Logical sessions/tabs/groups are seeded in a MemoryLogicalDriver
// and the native tabs in test/mock_chrome.js. Oracles assert stable logical IDs (never regenerated),
// stable UUID session mapping, live-link/native group agreement, and zero bookmark getSubTree calls
// or bookmark mutations on ordinary MOVE_LOGICAL_TABS operations.
const assert = require('node:assert/strict');

class MovementCheck {
    constructor(windowId, grouped = false, names = 'ABCDE') {
        this.windowId = windowId;
        this.grouped = grouped;
        this.names = names;
        this.saved = new Map(); // name -> seeded logical node
        this.live = new Map(); // name -> native tab snapshot
        this.group = null; // { logicalId, nativeGroupId }
        this.sessionId = null;
    }

    async prepare(store, mock) {
        const window = await chrome.windows.create({ id: this.windowId, type: 'normal', focused: this.windowId === 1 });
        const nativeGroupId = this.windowId * 10;
        if (this.grouped) mock.addNativeGroup(this.windowId, nativeGroupId, 'Destination', 'blue');
        const tabSpecs = [];
        for (const [index, name] of [...this.names].entries()) {
            const inGroup = this.grouped && (name === 'C' || name === 'D');
            const url = `https://example.com/${this.windowId}/${name}`;
            const native = await chrome.tabs.create({
                id: this.windowId * 100 + index,
                windowId: this.windowId,
                groupId: inGroup ? nativeGroupId : -1,
                active: name === 'A',
                index,
                url,
                title: name
            });
            this.live.set(name, native);
            tabSpecs.push({ name, url, inGroup, native });
        }
        // Seed a logical session whose container hierarchy mirrors the fixture: root tabs plus a
        // "Destination" group container holding C and D at the group boundary.
        const seeded = await mock.seedCoreRepository(store, async repository => {
            const sessionReceipt = await repository.createSession({ name: `Movement ${this.windowId}` });
            await sessionReceipt.materialized;
            const sessionId = sessionReceipt.value.sessionId;
            const nodes = new Map();
            let groupNode = null;
            // Create containers in names order: at the first grouped child's position create the
            // group container at the session root, then create its grouped children inside it.
            for (const spec of tabSpecs) {
                if (spec.inGroup) {
                    if (!groupNode) {
                        const groupReceipt = await repository.createGroup({ sessionId, containerId: sessionId, name: 'Destination', color: 'blue' });
                        await groupReceipt.materialized;
                        groupNode = groupReceipt.value;
                    }
                    const receipt = await repository.createTab({ sessionId, containerId: groupNode.logicalId, url: spec.url, title: spec.name });
                    await receipt.materialized;
                    nodes.set(spec.name, receipt.value);
                } else {
                    const receipt = await repository.createTab({ sessionId, containerId: sessionId, url: spec.url, title: spec.name });
                    await receipt.materialized;
                    nodes.set(spec.name, receipt.value);
                }
            }
            for (const spec of tabSpecs) {
                const node = nodes.get(spec.name);
                const link = await repository.attachLive({
                    nativeTabId: spec.native.id,
                    windowId: this.windowId,
                    nativeGroupId: spec.inGroup ? nativeGroupId : -1,
                    lastKnownIndex: spec.native.index,
                    lastKnownUrl: spec.url,
                    lastKnownTitle: spec.name
                }, node.logicalId);
                await link.materialized;
            }
            if (this.grouped) {
                const nativeLink = await repository.upsertNativeGroupLink({
                    windowId: this.windowId,
                    nativeGroupId,
                    sessionId,
                    logicalGroupId: groupNode.logicalId,
                    updatedAt: 1000
                });
                await nativeLink.materialized;
            }
            const activeNode = nodes.get('A');
            const active = await repository.setLastActiveLogical(sessionId, activeNode.logicalId);
            await active.materialized;
            return { sessionId, nodes, groupNode };
        });
        this.sessionId = seeded.sessionId;
        this.group = { ...seeded.groupNode, nativeGroupId };
        for (const [name, node] of seeded.nodes) this.saved.set(name, node);
    }

    async session() {
        const meta = await this.runtime.handleMessage({ type: 'GET_SESSION_META', windowId: this.windowId });
        if (!meta) return null;
        // Read the legacy-compatible snapshot only for ordering/group assertions. New default
        // sidebar paths use paged/delta messages, but this compatibility boundary preserves the
        // fixture's exact user-visible ordering oracle.
        return (await this.runtime.handleMessage({ type: 'GET_CURRENT_SESSION_STATE', windowId: this.windowId })).session;
    }

    async unmount(name) {
        const logical = this.saved.get(name);
        const response = await this.send({ type: 'UNMOUNT_LOGICAL_TAB', windowId: this.windowId, logicalId: logical.logicalId });
        assert.equal(response.success, true);
        this.live.delete(name);
    }

    send(message) {
        return this.runtime.handleMessage({ ...message, windowId: this.windowId }, {});
    }

    async move(names, target, position, order, groupedNames = []) {
        const before = await this.session();
        const beforeById = new Map(before.logicalTabs.map(tab => [tab.logicalId, tab]));
        const logical = name => this.saved.get(name);
        const targetLogicalId = target === 'group' ? this.group.logicalId : logical(target).logicalId;
        const response = await this.send({
            type: 'MOVE_LOGICAL_TABS',
            logicalIds: names.map(name => logical(name).logicalId),
            targetLogicalId,
            position
        });
        assert.equal(response.success, true, JSON.stringify(response));
        const after = await this.session();
        const afterById = new Map(after.logicalTabs.map(tab => [tab.logicalId, tab]));
        assert.equal(after.sessionId, before.sessionId);
        assert.deepEqual(Object.keys(after.groups), Object.keys(before.groups), 'Retain group containers, including empty ones');
        for (const [name, logicalNode] of this.saved) {
            const tab = afterById.get(logicalNode.logicalId);
            assert.ok(tab, `Retain logical node ${name}`);
            const beforeTab = beforeById.get(logicalNode.logicalId);
            assert.ok(beforeTab, `Seed logical node ${name} must be loaded before the move`);
            assert.equal(tab.logicalId, logicalNode.logicalId, 'Move must retain the stable logicalId');
            assert.deepEqual(tab.liveTabIds, this.live.has(name) ? [this.live.get(name).id] : [], `Retain live identity ${name}`);
            const expectedGroupId = groupedNames.includes(name) ? this.group.logicalId : null;
            assert.equal(tab.groupId || null, expectedGroupId, `Logical group membership ${name}`);
        }
        assert.equal(after.lastActiveLogicalTabId, logical('A').logicalId);
        // Build flat display name order from the container tree (root items + group children at the group position).
        const rootItems = after.logicalTabs.filter(tab => !tab.groupId);
        const groupChildren = new Map();
        for (const tab of after.logicalTabs) {
            if (!tab.groupId) continue;
            if (!groupChildren.has(tab.groupId)) groupChildren.set(tab.groupId, []);
            groupChildren.get(tab.groupId).push(tab);
        }
        // Session logicalTabs from legacy snapshot already follow DFS order matching the rendered tree.
        const logicalNames = new Map(after.logicalTabs.map(tab => [tab.logicalId, [...this.saved].find(([, node]) => node.logicalId === tab.logicalId)?.[0]]));
        // Ensure root order derived above was used by ordering the DFS sequence independently:
        const rootTabs = after.logicalTabs.filter(tab => !tab.groupId);
        const groupTabs = after.logicalTabs.filter(tab => tab.groupId);
        const dfs = [];
        const rootLabels = rootTabs.map(tab => {
            const group = after.groups[tab.containerId];
            return group ? null : tab;
        });
        // Simpler oracle: root order from repository container page, interleaving group children at group positions.
        const rootPage = await this.runtime.repository.getContainerPage(after.sessionId, { limit: 100 });
        for (const item of rootPage.items) {
            if (item.kind === 'group') {
                const groupPage = await this.runtime.repository.getContainerPage(item.logicalId, { limit: 100 });
                for (const child of groupPage.items) dfs.push(child.title);
            } else dfs.push(item.title);
        }
        assert.deepEqual(dfs, order, 'Logical tree order (root + group children at container position)');
        assert.equal(logicalNames.size, after.logicalTabs.length);
        const live = (await chrome.tabs.query({ windowId: this.windowId })).sort((a, b) => a.index - b.index);
        for (const [name, tab] of this.live) {
            assert.equal(live.find(item => item.id === tab.id).groupId,
                groupedNames.includes(name) ? this.group.nativeGroupId : -1, `Native group for ${name}`);
        }
        assert.deepEqual(live.map(tab => tab.id), order.filter(name => this.live.has(name)).map(name => this.live.get(name).id),
            'Native tab order');
    }
}

async function main() {
    const mock = await import('./mock_chrome.js');
    const { startBackgroundForTest, createBackgroundStore, getBookmarkCallCounts, resetBookmarkCallCounts } = mock;
    const store = createBackgroundStore();
    const checks = [
        new MovementCheck(1, true),
        new MovementCheck(2, true),
        new MovementCheck(3, false),
        new MovementCheck(4, false),
        new MovementCheck(5, true, 'XCDAB'),
        new MovementCheck(6, true, 'XABCD'),
        new MovementCheck(7, true, 'XCDAB')
    ];
    const windowToSession = {};
    for (const check of checks) {
        await check.prepare(store, mock);
        windowToSession[check.windowId] = check.sessionId;
    }
    await chrome.storage.local.set({ windowToSession });
    // Legacy full-state snapshot assertions are opt-in behind the explicit non-default flag.
    const runtime = await startBackgroundForTest({ store, legacyFullStateCompatibility: true });
    await runtime.init({ isInstallation: true });
    for (const check of checks) check.runtime = runtime;
    resetBookmarkCallCounts();

    const [grouping, ungrouping, forward, backward, leading, trailing, mixed] = checks;
    const cases = [
        ['multiselect into existing group, then repeat with stable logical IDs', async () => {
            await grouping.move(['A', 'B'], 'group', 'inside', ['C', 'D', 'A', 'B', 'E'], ['C', 'D', 'A', 'B']);
            await grouping.move(['A', 'B'], 'C', 'before', ['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D']);
        }],
        ['multiselect out of group', () => ungrouping.move(['C', 'D'], 'A', 'before', ['C', 'D', 'A', 'B', 'E'])],
        ['forward move, reversed selection, and saved-only tabs', async () => {
            await forward.move(['A', 'B'], 'E', 'before', ['C', 'D', 'A', 'B', 'E']);
            await forward.unmount('D');
            // Repository moveNodes preserves the selected nodes' logical order (A before B),
            // regardless of the reversed selection array order sent by the caller.
            await forward.move(['B', 'A'], 'E', 'after', ['C', 'D', 'E', 'A', 'B']);
            await forward.move(['E', 'D'], 'C', 'before', ['D', 'E', 'C', 'A', 'B']);
            await forward.move(['D'], 'B', 'after', ['E', 'C', 'A', 'B', 'D']);
            await forward.move(['E', 'B'], 'A', 'after', ['C', 'A', 'E', 'B', 'D']);
        }],
        ['backward move then repeat selection after repository state', async () => {
            await backward.move(['D', 'E'], 'B', 'before', ['A', 'D', 'E', 'B', 'C']);
            await backward.move(['D', 'E'], 'A', 'before', ['D', 'E', 'A', 'B', 'C']);
        }],
        ['ungrouped selection entering before first live group member', () =>
            leading.move(['A', 'B'], 'C', 'before', [...'XABCD'], [...'ABCD'])],
        ['ungrouped selection entering after last live group member', () =>
            trailing.move(['A', 'B'], 'D', 'after', [...'XCDAB'], [...'CDAB'])],
        ['mixed existing and new group members', async () => {
            await mixed.move(['A', 'D'], 'C', 'before', [...'XADCB'], [...'ADC']);
            await mixed.move(['B', 'C'], 'D', 'after', [...'XADBC'], [...'ADBC']);
        }]
    ];
    const failures = [];
    for (const [name, run] of cases) {
        try { await run(); console.log(`PASS ${name}`); }
        catch (error) { failures.push(`${name}: ${error.message}`); }
    }
    assert.deepEqual(failures, [], 'MOVE_LOGICAL_TABS regressions');
    assert.equal(getBookmarkCallCounts().getSubTree || 0, 0, 'MOVE_LOGICAL_TABS must issue zero getSubTree calls');
    assert.equal(Object.values(getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0), 0, 'MOVE_LOGICAL_TABS must not touch bookmarks');
}

main().catch(error => { console.error(error); process.exitCode = 1; });

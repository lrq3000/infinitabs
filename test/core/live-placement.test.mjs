import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveNativePlacement } from '../../src/core/live-placement.js';

const makeNodeMap = (nodes, groups = []) => {
    const map = new Map();
    for (const node of [...groups, ...nodes]) map.set(node.logicalId, node);
    return map;
};

const makeLookups = (nodeMap, groupMap = nodeMap) => ({
    getNode: async logicalId => nodeMap.get(logicalId) ?? null,
    getGroupNode: async logicalId => groupMap.get(logicalId) ?? null
});

test('left live anchor after wins for ungrouped tabs and ignores internal helper tabs', async () => {
    const nodes = new Map([
        ['giraffe', { logicalId: 'giraffe', sessionId: 's1', kind: 'tab', containerId: 's1', label: 10 }],
        ['dog', { logicalId: 'dog', sessionId: 's1', kind: 'tab', containerId: 's1', label: 20 }],
        ['cat', { logicalId: 'cat', sessionId: 's1', kind: 'tab', containerId: 's1', label: 30 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 3, index: 1, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: -1, windowId: 1, url: 'https://giraffe' },
            { id: 3, index: 1, groupId: -1, windowId: 1, url: 'https://cat' },
            { id: 99, index: 2, groupId: -1, windowId: 1, internalTab: true, url: 'chrome-extension://abc/popup.html' },
            { id: 2, index: 3, groupId: -1, windowId: 1, url: 'https://dog' }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'giraffe'], [2, 'dog'], [3, 'cat'], [99, 'missing']]),
        liveGroupLinks: new Map(),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'giraffe', relation: 'after' });
});

test('saved suffix after left anchor is preserved because placement anchors after the live node', async () => {
    const nodes = new Map([
        ['A', { logicalId: 'A', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 10 }],
        ['S', { logicalId: 'S', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 12 }]
    ]);
    const groups = new Map(nodes);
    groups.set('group-1', { logicalId: 'group-1', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 });
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: 7, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 7, windowId: 1 },
            { id: 2, index: 1, groupId: 7, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'A']]),
        liveGroupLinks: new Map([['1:7', 'group-1']]),
        ...makeLookups(nodes, groups)
    });
    assert.deepEqual(placement, { containerId: 'group-1', anchorLogicalId: 'A', relation: 'after' });
});

test('right fallback anchors before the right live tab preserving a saved prefix', async () => {
    const nodes = new Map([
        ['S', { logicalId: 'S', sessionId: 's1', kind: 'tab', containerId: 's1', label: 10 }],
        ['A', { logicalId: 'A', sessionId: 's1', kind: 'tab', containerId: 's1', label: 20 }],
        ['B', { logicalId: 'B', sessionId: 's1', kind: 'tab', containerId: 's1', label: 30 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 0, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 2, index: 0, groupId: -1, windowId: 1 },
            { id: 1, index: 1, groupId: -1, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'A']]),
        liveGroupLinks: new Map(),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'A', relation: 'before' });
});

test('ungrouped tab after a grouped live member anchors after the top-level group boundary in root', async () => {
    const nodes = new Map([
        ['group-1', { logicalId: 'group-1', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 }],
        ['member', { logicalId: 'member', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 10 }],
        ['later', { logicalId: 'later', sessionId: 's1', kind: 'tab', containerId: 's1', label: 20 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 9, windowId: 1 },
            { id: 2, index: 1, groupId: -1, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'member']]),
        liveGroupLinks: new Map([['1:9', 'group-1']]),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'group-1', relation: 'after' });
});

test('ungrouped tab before a grouped live member anchors before the top-level group node', async () => {
    const nodes = new Map([
        ['group-1', { logicalId: 'group-1', sessionId: 's1', kind: 'group', containerId: 's1', label: 20 }],
        ['member', { logicalId: 'member', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 10 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 0, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 2, index: 0, groupId: -1, windowId: 1 },
            { id: 1, index: 1, groupId: 9, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'member']]),
        liveGroupLinks: new Map([['1:9', 'group-1']]),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'group-1', relation: 'before' });
});

test('logical group containment also anchors at the group boundary even when native group metadata is absent', async () => {
    const nodes = new Map([
        ['group-1', { logicalId: 'group-1', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 }],
        ['member', { logicalId: 'member', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 10 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: -1 },
        windowTabs: [
            { id: 1, index: 0, groupId: -1 },
            { id: 2, index: 1, groupId: -1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'member']]),
        liveGroupLinks: new Map(),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'group-1', relation: 'after' });
});

test('nested logical groups anchor on the top-level group node in root', async () => {
    const nodes = new Map([
        ['top-group', { logicalId: 'top-group', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 }],
        ['nested-group', { logicalId: 'nested-group', sessionId: 's1', kind: 'group', containerId: 'top-group', label: 10 }],
        ['member', { logicalId: 'member', sessionId: 's1', kind: 'tab', containerId: 'nested-group', label: 10 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: -1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 99 },
            { id: 2, index: 1, groupId: -1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'member']]),
        liveGroupLinks: new Map([['undefined:99', 'nested-group']]),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'top-group', relation: 'after' });
});

test('grouped target only considers live neighbors in the same native group inside the target container', async () => {
    const nodes = new Map([
        ['A', { logicalId: 'A', sessionId: 's1', kind: 'tab', containerId: 'group-7', label: 10 }],
        ['B', { logicalId: 'B', sessionId: 's1', kind: 'tab', containerId: 'group-8', label: 10 }]
    ]);
    const groups = new Map(nodes);
    groups.set('group-7', { logicalId: 'group-7', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 });
    groups.set('group-8', { logicalId: 'group-8', sessionId: 's1', kind: 'group', containerId: 's1', label: 20 });
    const placement = await resolveNativePlacement({
        nativeTab: { id: 3, index: 2, groupId: 7, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 7, windowId: 1 },
            { id: 2, index: 1, groupId: 8, windowId: 1 },
            { id: 3, index: 2, groupId: 7, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'A'], [2, 'B']]),
        liveGroupLinks: new Map([['1:7', 'group-7'], ['1:8', 'group-8']]),
        ...makeLookups(nodes, groups)
    });
    assert.deepEqual(placement, { containerId: 'group-7', anchorLogicalId: 'A', relation: 'after' });
});

test('grouped target ignores same-group stale mappings whose logical node is not in the target container', async () => {
    const nodes = new Map([
        ['A', { logicalId: 'A', sessionId: 's1', kind: 'tab', containerId: 'group-7', label: 10 }],
        ['stale', { logicalId: 'stale', sessionId: 's1', kind: 'tab', containerId: 's1', label: 10 }]
    ]);
    const groups = new Map(nodes);
    groups.set('group-7', { logicalId: 'group-7', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 });
    const placement = await resolveNativePlacement({
        nativeTab: { id: 3, index: 2, groupId: 7, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 7, windowId: 1 },
            { id: 2, index: 1, groupId: 7, windowId: 1 },
            { id: 3, index: 2, groupId: 7, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'A'], [2, 'stale']]),
        liveGroupLinks: new Map([['1:7', 'group-7']]),
        ...makeLookups(nodes, groups)
    });
    assert.deepEqual(placement, { containerId: 'group-7', anchorLogicalId: 'A', relation: 'after' });
});

test('same URLs on different native tab IDs map by native identity and not URL', async () => {
    const nodes = new Map([
        ['logical-a', { logicalId: 'logical-a', sessionId: 's1', kind: 'tab', containerId: 's1', label: 10 }],
        ['logical-b', { logicalId: 'logical-b', sessionId: 's1', kind: 'tab', containerId: 's1', label: 20 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 30, index: 2, groupId: -1, windowId: 1, url: 'https://same' },
        windowTabs: [
            { id: 10, index: 0, groupId: -1, windowId: 1, url: 'https://same' },
            { id: 20, index: 1, groupId: -1, windowId: 1, url: 'https://same' },
            { id: 30, index: 2, groupId: -1, windowId: 1, url: 'https://same' }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[10, 'logical-a'], [20, 'logical-b']]),
        liveGroupLinks: new Map(),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: 'logical-b', relation: 'after' });
});

test('unattached, internal, unloaded, and other-session candidates are ignored; no eligible anchor yields endOfContainer', async () => {
    const nodes = new Map([
        ['other-session', { logicalId: 'other-session', sessionId: 's2', kind: 'tab', containerId: 's2', label: 10 }]
    ]);
    const placement = await resolveNativePlacement({
        nativeTab: { id: 5, index: 3, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: -1, windowId: 1 },
            { id: 2, index: 1, groupId: -1, windowId: 1, internal: true },
            { id: 3, index: 2, groupId: -1, windowId: 1, url: 'chrome-extension://abc/bridge.html' },
            { id: 4, index: 2, groupId: -1, windowId: 1 },
            { id: 5, index: 3, groupId: -1, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([
            [1, 'missing-node'],
            [2, 'internal-logical'],
            [3, 'bridge-logical'],
            [4, 'other-session']
        ]),
        liveGroupLinks: new Map(),
        ...makeLookups(nodes)
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: null, relation: 'after', endOfContainer: true });
});

test('unknown native group mapping falls back to session root endOfContainer without scanning nodes', async () => {
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: 77, windowId: 1 },
        windowTabs: [
            { id: 1, index: 0, groupId: 77, windowId: 1 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'someone']]),
        liveGroupLinks: new Map(),
        getNode: async () => null,
        getGroupNode: async () => null
    });
    assert.deepEqual(placement, { containerId: 's1', anchorLogicalId: null, relation: 'after', endOfContainer: true });
});

test('grouped target right fallback filters by same native group and target container while preserving a saved prefix', async () => {
    const nodes = new Map([
        ['S', { logicalId: 'S', sessionId: 's1', kind: 'tab', containerId: 'group-7', label: 10 }],
        ['B', { logicalId: 'B', sessionId: 's1', kind: 'tab', containerId: 'group-7', label: 30 }],
        ['stale', { logicalId: 'stale', sessionId: 's1', kind: 'tab', containerId: 's1', label: 10 }],
        ['C', { logicalId: 'C', sessionId: 's1', kind: 'tab', containerId: 'group-8', label: 10 }]
    ]);
    const groups = new Map(nodes);
    groups.set('group-7', { logicalId: 'group-7', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 });
    groups.set('group-8', { logicalId: 'group-8', sessionId: 's1', kind: 'group', containerId: 's1', label: 20 });
    const placement = await resolveNativePlacement({
        nativeTab: { id: 3, index: 0, groupId: 7, windowId: 1 },
        windowTabs: [
            { id: 3, index: 0, groupId: 7, windowId: 1 },
            { id: 2, index: 1, groupId: 7, windowId: 1 },
            { id: 4, index: 2, groupId: 8, windowId: 1 },
            { id: 5, index: 3, groupId: 7, windowId: 1 }
        ],
        sessionId: 's1',
        // id 2 is same-group but points at a node outside group-7; id 4 is inside group-8; only id 5 is eligible on the right.
        liveByNativeTabId: new Map([[2, 'stale'], [4, 'C'], [5, 'B']]),
        liveGroupLinks: new Map([['1:7', 'group-7'], ['1:8', 'group-8']]),
        ...makeLookups(nodes, groups)
    });
    // Right fallback anchors before B so the saved prefix S stays before placed items inside group-7.
    assert.deepEqual(placement, { containerId: 'group-7', anchorLogicalId: 'B', relation: 'before' });
});

test('liveGroupLinks lookup accepts object maps and nested window maps in addition to composite string keys', async () => {
    const nodes = new Map([
        ['A', { logicalId: 'A', sessionId: 's1', kind: 'tab', containerId: 'group-1', label: 10 }]
    ]);
    const groups = new Map(nodes);
    groups.set('group-1', { logicalId: 'group-1', sessionId: 's1', kind: 'group', containerId: 's1', label: 10 });
    const placement = await resolveNativePlacement({
        nativeTab: { id: 2, index: 1, groupId: 5, windowId: 4 },
        windowTabs: [
            { id: 1, index: 0, groupId: 5, windowId: 4 },
            { id: 2, index: 1, groupId: 5, windowId: 4 }
        ],
        sessionId: 's1',
        liveByNativeTabId: new Map([[1, 'A']]),
        liveGroupLinks: { '4:5': { logicalGroupId: 'group-1' } },
        ...makeLookups(nodes, groups)
    });
    assert.deepEqual(placement, { containerId: 'group-1', anchorLogicalId: 'A', relation: 'after' });
});

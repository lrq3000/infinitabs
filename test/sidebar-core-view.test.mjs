// Pure Node tests for SidebarSessionView: fake transport + fake row renderer, no DOM globals.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SidebarSessionView } from '../src/sidebar-session-view.js';

const LABEL_GAP = 1048576;
const settleAsync = async () => {
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
};

class FakeTimers {
    constructor() {
        this.now = 0;
        this.nextId = 1;
        this.timers = new Map();
    }

    setTimeout(callback, delay = 0) {
        const id = this.nextId++;
        this.timers.set(id, { callback, due: this.now + Math.max(0, Number(delay) || 0) });
        return id;
    }

    clearTimeout(id) { this.timers.delete(id); }

    async advance(ms) {
        this.now += ms;
        for (;;) {
            const due = [...this.timers.entries()].filter(([, timer]) => timer.due <= this.now)
                .sort((left, right) => left[1].due - right[1].due);
            if (due.length === 0) break;
            const [id, timer] = due[0];
            this.timers.delete(id);
            timer.callback();
            await settleAsync();
        }
    }
}

class FakeRenderer {
    constructor({ scrollTop = 0, height = 640 } = {}) {
        this.viewport = { scrollTop, height };
        this.rows = new Map();
        this.fullRenders = 0;
        this.renderSnapshots = [];
        this.patches = [];
        this.inserts = [];
        this.moves = [];
        this.removals = [];
        this.metrics = [];
    }

    getViewport() { return { ...this.viewport }; }
    setScrollTop(value) { this.viewport.scrollTop = Math.max(0, Number(value) || 0); }

    renderWindow(snapshot) {
        this.fullRenders += 1;
        this.renderSnapshots.push(snapshot);
        this.rows = new Map(snapshot.rows.map(row => [row.logicalId, {
            ...row,
            identityToken: this.rows.get(row.logicalId)?.identityToken ?? Symbol(row.logicalId)
        }]));
        this.lastSnapshot = snapshot;
    }

    patchRow(row) {
        this.patches.push(row);
        const existing = this.rows.get(row.logicalId);
        if (existing) this.rows.set(row.logicalId, { ...row, identityToken: existing.identityToken });
    }

    insertRow(row, beforeLogicalId, meta) {
        this.inserts.push({ row, beforeLogicalId, meta });
        if (!this.rows.has(row.logicalId)) {
            this.rows.set(row.logicalId, { ...row, identityToken: Symbol(row.logicalId) });
        }
    }

    moveRow(logicalId, beforeLogicalId) {
        this.moves.push({ logicalId, beforeLogicalId });
        if (!this.rows.has(logicalId)) return;
        const entries = [...this.rows.entries()].filter(([id]) => id !== logicalId);
        const moved = this.rows.get(logicalId);
        const insertAt = beforeLogicalId ? entries.findIndex(([id]) => id === beforeLogicalId) : -1;
        if (insertAt === -1) entries.push([logicalId, moved]);
        else entries.splice(insertAt, 0, [logicalId, moved]);
        this.rows = new Map(entries);
    }

    removeRow(logicalId) {
        this.removals.push(logicalId);
        this.rows.delete(logicalId);
    }

    setWindowMetrics(meta) { this.metrics.push(meta); }
    getRenderedRowCount() { return this.rows.size; }
    getElement() { return null; }

    resetCounters() {
        this.patches = [];
        this.inserts = [];
        this.moves = [];
        this.removals = [];
        this.metrics = [];
        this.renderSnapshots = [];
    }
}

class FakeTransport {
    constructor(handler) {
        this.handler = handler;
        this.messages = [];
        this.pageCalls = [];
        this.searchCalls = [];
    }

    sendMessage = async message => {
        const copy = structuredClone(message);
        this.messages.push(copy);
        if (message.type === 'GET_CONTAINER_PAGE') this.pageCalls.push(copy);
        if (message.type === 'SEARCH_LOGICAL_NODES') this.searchCalls.push(copy);
        return await this.handler(message);
    };
}

function makeSimpleSession({ count = 30, sessionId = 'session-1', groupDefs = null } = {}) {
    const sessionRoot = sessionId;
    // rootItems is an ordered mix of tabs and group nodes; childrenByContainer stores group children.
    const rootItems = [];
    const childrenByContainer = new Map();
    const nodeById = new Map();
    let labelCounter = 0;
    const makeTab = (logicalId, title, containerId, extra = {}) => {
        labelCounter += 1;
        return {
            logicalId,
            sessionId,
            kind: 'tab',
            containerId,
            label: labelCounter * LABEL_GAP,
            revision: 1,
            url: `https://example.test/${logicalId}`,
            title,
            createdAt: 1,
            updatedAt: 1,
            liveTabIds: [],
            ...extra
        };
    };
    const makeGroup = (logicalId, name, color, containerId) => ({
        logicalId,
        sessionId,
        kind: 'group',
        containerId,
        label: 0,
        revision: 1,
        name,
        color,
        childCount: 0,
        logicalTabCount: 0
    });
    if (groupDefs) {
        let tabIndex = 0;
        for (const def of groupDefs) {
            if (def.kind === 'group') {
                const group = makeGroup(def.logicalId, def.name, def.color, rootItems.length ? rootItems[rootItems.length - 1]?.containerId ?? sessionRoot : sessionRoot);
                // Root groups belong to the session root; nested groups belong to their explicit parent container.
                group.containerId = def.containerId ?? sessionRoot;
                group.label = ++labelCounter * LABEL_GAP;
                group.childCount = def.children?.length ?? 0;
                group.logicalTabCount = (def.children ?? []).filter(child => child.kind !== 'group').length;
                rootItems.push(group);
                nodeById.set(group.logicalId, group);
                const childList = [];
                for (const child of def.children ?? []) {
                    if (child.kind === 'group') {
                        const nested = makeGroup(child.logicalId, child.name, child.color, group.logicalId);
                        nested.label = ++labelCounter * LABEL_GAP;
                        nested.childCount = child.children?.length ?? 0;
                        nested.logicalTabCount = (child.children ?? []).filter(c => c.kind !== 'group').length;
                        childList.push(nested);
                        nodeById.set(nested.logicalId, nested);
                        childrenByContainer.set(nested.logicalId, child.children.map(c => makeTab(c.logicalId, c.title, nested.logicalId, c)));
                    } else {
                        const tab = makeTab(child.logicalId, child.title, group.logicalId, child);
                        childList.push(tab);
                        nodeById.set(tab.logicalId, tab);
                    }
                }
                childrenByContainer.set(group.logicalId, childList);
            } else {
                const tab = makeTab(def.logicalId, def.title, sessionRoot, def);
                rootItems.push(tab);
                nodeById.set(tab.logicalId, tab);
            }
        }
    } else {
        for (let index = 0; index < count; index += 1) {
            const tab = makeTab(`tab-${index}`, `Tab ${index}`, sessionRoot);
            rootItems.push(tab);
            nodeById.set(tab.logicalId, tab);
        }
    }
    const allItems = [...nodeById.values()];
    const meta = {
        sessionId,
        name: 'Fake Session',
        lastActiveLogicalId: rootItems.find(item => item.kind === 'tab')?.logicalId ?? null,
        logicalTabCount: allItems.filter(item => item.kind === 'tab').length,
        rootItemCount: rootItems.length,
        activeNativeTabId: null
    };

    const pageForContainer = (containerId, { anchorLogicalId = null, afterLabel = null, beforeLabel = null, direction = 'next', limit = 100 } = {}) => {
        const items = containerId === sessionRoot ? rootItems : (childrenByContainer.get(containerId) ?? []);
        const sorted = [...items].sort((left, right) => left.label - right.label);
        const page = { containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: sorted.length };
        if (anchorLogicalId) {
            const anchorIndex = sorted.findIndex(item => item.logicalId === anchorLogicalId);
            if (anchorIndex !== -1) {
                const beforeTarget = Math.floor(limit / 2);
                const afterTarget = limit - 1 - beforeTarget;
                const before = sorted.slice(Math.max(0, anchorIndex - beforeTarget), anchorIndex);
                const after = sorted.slice(anchorIndex + 1, anchorIndex + 1 + afterTarget);
                page.items = [...before, sorted[anchorIndex], ...after];
                page.hasMoreBefore = anchorIndex - before.length > 0;
                page.hasMoreAfter = anchorIndex + 1 + after.length < sorted.length;
                return page;
            }
        }
        if (direction === 'prev' && beforeLabel === null && afterLabel === null) {
            page.items = sorted.slice(-limit);
            page.hasMoreBefore = sorted.length > page.items.length;
            return page;
        }
        if (direction === 'prev' && beforeLabel !== null) {
            const before = sorted.filter(item => item.label < beforeLabel).slice(-limit);
            page.items = before;
            const firstIndex = before.length ? sorted.findIndex(item => item.logicalId === before[0].logicalId) : 0;
            page.hasMoreBefore = firstIndex > 0;
            page.hasMoreAfter = before.length < sorted.length;
            return page;
        }
        if (afterLabel !== null) {
            const after = sorted.filter(item => item.label > afterLabel).slice(0, limit);
            page.items = after;
            const last = after[after.length - 1];
            const lastIndex = last ? sorted.findIndex(item => item.logicalId === last.logicalId) : sorted.length - 1;
            page.hasMoreBefore = sorted[0]?.label <= afterLabel;
            page.hasMoreAfter = lastIndex >= 0 && lastIndex < sorted.length - 1;
            return page;
        }
        page.items = sorted.slice(0, limit);
        page.hasMoreAfter = page.items.length < sorted.length;
        return page;
    };

    const transport = new FakeTransport(async message => {
        if (message.type === 'GET_SESSION_META') return { ...meta };
        if (message.type === 'GET_CONTAINER_PAGE') {
            const page = pageForContainer(message.containerId, message);
            return { ...page, items: page.items.map(item => ({ ...item, liveTabIds: [...(item.liveTabIds ?? [])] })) };
        }
        if (message.type === 'GET_LOGICAL_ITEMS') {
            return { items: message.logicalIds.map(id => nodeById.get(id)).filter(Boolean).map(item => ({ ...item, liveTabIds: [...(item.liveTabIds ?? [])] })) };
        }
        if (message.type === 'GET_SESSIONS_LIST') return { sessions: [{ sessionId, name: meta.name, lastActiveLogicalId: meta.lastActiveLogicalId, logicalTabCount: meta.logicalTabCount }] };
        return {};
    });
    return { transport, meta, rootItems, childrenByContainer, nodeById };
}

function makeBigSessionTransport({ total = 50000, sessionId = 'big-s1', windowId = 7, pageSizeCap = 200 } = {}) {
    const labelForIndex = index => (index + 1) * LABEL_GAP;
    const nodeForIndex = index => ({
        logicalId: `big-${index}`,
        sessionId,
        kind: 'tab',
        containerId: sessionId,
        label: labelForIndex(index),
        revision: 1,
        url: `https://big.test/${index}`,
        title: `Big row ${index}`,
        liveTabIds: index < 3 ? [1000 + index] : []
    });
    const meta = {
        sessionId,
        name: 'Big Session',
        lastActiveLogicalId: 'big-0',
        logicalTabCount: total,
        rootItemCount: total,
        activeNativeTabId: null
    };
    const transport = new FakeTransport(async message => {
        if (message.type === 'GET_SESSION_META') return { ...meta };
        if (message.type === 'GET_CONTAINER_PAGE') {
            const limit = Math.min(pageSizeCap, Math.max(1, Number(message.limit) || 100));
            const page = { containerId: message.containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: total };
            if (message.anchorLogicalId) {
                const match = /^big-(\d+)$/.exec(message.anchorLogicalId);
                const anchorIndex = match ? Number(match[1]) : -1;
                if (anchorIndex >= 0 && anchorIndex < total) {
                    const beforeTarget = Math.floor(limit / 2);
                    const afterTarget = limit - 1 - beforeTarget;
                    const start = Math.max(0, anchorIndex - beforeTarget);
                    const end = Math.min(total, anchorIndex + 1 + afterTarget);
                    for (let index = start; index < end; index += 1) page.items.push(nodeForIndex(index));
                    page.hasMoreBefore = start > 0;
                    page.hasMoreAfter = end < total;
                    return page;
                }
            }
            if (message.direction === 'prev') {
                if (message.beforeLabel === null || message.beforeLabel === undefined) {
                    const start = Math.max(0, total - limit);
                    for (let index = start; index < total; index += 1) page.items.push(nodeForIndex(index));
                    page.hasMoreBefore = start > 0;
                    return page;
                }
                // beforeLabel -> highest index with label < beforeLabel
                const beforeIndex = Math.floor((message.beforeLabel - 1) / LABEL_GAP) - 1;
                const maxIndex = Math.min(total - 1, beforeIndex);
                const start = Math.max(0, maxIndex - limit + 1);
                for (let index = start; index <= maxIndex; index += 1) page.items.push(nodeForIndex(index));
                page.hasMoreBefore = start > 0;
                page.hasMoreAfter = maxIndex < total - 1;
                return page;
            }
            let startIndex = 0;
            if (message.afterLabel !== null && message.afterLabel !== undefined) {
                // first index with label > afterLabel
                const floorIndex = Math.floor(message.afterLabel / LABEL_GAP);
                startIndex = Math.max(0, Math.min(total, floorIndex));
                // Ensure strictly greater label: label(index) = (index+1)*G
                if (startIndex > 0 && labelForIndex(startIndex - 1) <= message.afterLabel) {
                    // startIndex already is first with label > if afterLabel < label(startIndex)
                }
                while (startIndex < total && labelForIndex(startIndex) <= message.afterLabel) startIndex += 1;
            }
            const end = Math.min(total, startIndex + limit);
            for (let index = startIndex; index < end; index += 1) page.items.push(nodeForIndex(index));
            page.hasMoreBefore = startIndex > 0;
            page.hasMoreAfter = end < total;
            return page;
        }
        if (message.type === 'GET_LOGICAL_ITEMS') {
            return {
                items: message.logicalIds.map(id => {
                    const match = /^big-(\d+)$/.exec(id);
                    return match ? nodeForIndex(Number(match[1])) : null;
                }).filter(Boolean)
            };
        }
        if (message.type === 'GET_SESSIONS_LIST') {
            return { sessions: [{ sessionId, name: meta.name, lastActiveLogicalId: meta.lastActiveLogicalId, logicalTabCount: total }] };
        }
        return {};
    });
    return { transport, meta, nodeForIndex };
}

async function loadView({ sessionCount = 30, pageSize = 100, maxCachedItems = 500, renderer = null, timers = null, onSearchUpdated = null, windowId = 11, groupDefs = null } = {}) {
    const session = makeSimpleSession({ count: sessionCount, groupDefs });
    const fakeRenderer = renderer ?? new FakeRenderer();
    const fakeTimers = timers ?? new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage,
        windowId,
        renderer: fakeRenderer,
        pageSize,
        maxCachedItems,
        overscan: 20,
        rowHeight: 32,
        timers: fakeTimers,
        onSearchUpdated
    });
    await view.loadInitial();
    return { view, session, renderer: fakeRenderer, timers: fakeTimers };
}

test('loadInitial uses bounded GET_SESSION_META + GET_CONTAINER_PAGE and never requests a full session', async () => {
    const { view, session, renderer } = await loadView({ sessionCount: 30, pageSize: 100 });
    assert.equal(view.getSessionId(), 'session-1');
    assert.equal(view.getMeta().logicalTabCount, 30);
    assert.equal(renderer.fullRenders, 1);
    assert.ok(renderer.rows.size <= 61);
    assert.equal(session.transport.messages[0].type, 'GET_SESSION_META');
    assert.equal(session.transport.messages[1].type, 'GET_CONTAINER_PAGE');
    assert.equal(session.transport.messages[1].limit, 100);
    assert.equal(session.transport.messages[1].containerId, 'session-1');
    assert.equal(session.transport.messages.some(message => message.type === 'GET_LOGICAL_ITEMS'), false);
    assert.equal(session.transport.messages.some(message => message.type === 'GET_CURRENT_SESSION_STATE'), false);
    assert.equal(view.getDomRowCount(), renderer.rows.size);
});

test('metadata upsert patches exactly one row, preserves sibling element identities, and ignores stale revisions', async () => {
    const { view, renderer, session } = await loadView({ sessionCount: 12 });
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const siblingTokens = new Map([...renderer.rows.entries()].map(([id, row]) => [id, row.identityToken]));
    const target = renderer.rows.get('tab-2');
    const updated = { ...session.nodeById.get('tab-2'), title: 'Renamed title', revision: 2 };
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [updated],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.patchedRows, 1);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.equal(renderer.patches.length, 1);
    assert.equal(renderer.patches[0].logicalId, 'tab-2');
    assert.equal(renderer.patches[0].node.title, 'Renamed title');
    assert.equal(renderer.rows.get('tab-2').identityToken, target.identityToken, 'existing DOM element reused by patch');
    for (const [id, row] of renderer.rows) {
        assert.equal(row.identityToken, siblingTokens.get(id), `identity preserved for ${id}`);
    }
    // Revision 1 upsert arriving late must be ignored entirely.
    renderer.resetCounters();
    const staleSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [{ ...updated, title: 'Stale title', revision: 1 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(staleSummary.patchedRows, 0);
    assert.equal(renderer.patches.length, 0);
    assert.equal(view.rowsByLogicalId.get('tab-2').title, 'Renamed title');
});

test('active highlight updates only old and new rows and stays distinct from selection and keyboard cursor', async () => {
    const { view, renderer } = await loadView({ sessionCount: 10 });
    renderer.resetCounters();
    view.setSelectedLogicalIds(new Set(['tab-5']));
    assert.equal(renderer.patches.length, 1);
    assert.equal(renderer.patches[0].selected, true);
    assert.equal(renderer.patches[0].active, false, 'selection must not turn into the active highlight');
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: 'tab-5',
        sessionMeta: { name: 'Fake Session', lastActiveLogicalId: 'tab-5', logicalTabCount: 10 }
    });
    assert.equal(summary.activeChanged, true);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.equal(renderer.patches.length, 2);
    const byId = new Map(renderer.patches.map(row => [row.logicalId, row]));
    assert.equal(byId.get('tab-0').active, false);
    assert.equal(byId.get('tab-5').active, true);
    assert.equal(renderer.rows.get('tab-5').active, true);
    assert.equal(renderer.rows.get('tab-5').selected, true);
    view.setKeyboardCursor('tab-7');
    assert.equal(view.getActiveLogicalId(), 'tab-5');
    assert.equal(renderer.rows.get('tab-7').keyboardCursor, true);
    assert.equal(renderer.rows.get('tab-7').active, false);
});

test('live change patches only the affected row; delete removes only that row; stale delete is ignored', async () => {
    const { view, renderer } = await loadView({ sessionCount: 10 });
    renderer.resetCounters();
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [],
        liveChanges: [{ logicalId: 'tab-3', liveTabIds: [501, 502], revision: 1, windowId: 11 }],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.patchedRows, 1);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.patches.length, 1);
    assert.equal(renderer.patches[0].logicalId, 'tab-3');
    assert.deepEqual(renderer.patches[0].node.liveTabIds, [501, 502]);
    assert.equal(renderer.rows.get('tab-3').live, true);
    assert.equal(renderer.rows.get('tab-4').live, false);

    renderer.resetCounters();
    const deleteSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'tab-4', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(deleteSummary.deletedRows, 1);
    assert.equal(deleteSummary.fullRenders, 0);
    assert.deepEqual(renderer.removals, ['tab-4']);
    assert.equal(renderer.fullRenders, 1, 'initial render count unchanged by delete');
    assert.equal(view.rowsByLogicalId.has('tab-4'), false);
    renderer.resetCounters();
    const staleDelete = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'tab-4', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(staleDelete.deletedRows, 0);
    assert.equal(renderer.removals.length, 0);
});

test('moved delta repositions a loaded row by anchor logicalId via moveRow, without full re-render', async () => {
    const { view, renderer } = await loadView({ sessionCount: 10 });
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const tokensBefore = new Map([...renderer.rows.entries()].map(([id, row]) => [id, row.identityToken]));
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [{ logicalId: 'tab-5', containerId: 'session-1', anchorLogicalId: 'tab-2', relation: 'before', revision: 2 }],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.movedRows, 1);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.deepEqual(renderer.moves, [{ logicalId: 'tab-5', beforeLogicalId: 'tab-2' }]);
    const root = view.containers.get('session-1');
    assert.deepEqual(root.items.map(item => item.logicalId).slice(0, 6), ['tab-0', 'tab-1', 'tab-5', 'tab-2', 'tab-3', 'tab-4']);
    for (const [id, token] of tokensBefore) {
        assert.equal(renderer.rows.get(id)?.identityToken, token, `row ${id} reused`);
    }

    // Move after anchor: DOM must be positioned before the row following the anchor.
    renderer.resetCounters();
    const afterSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [{ logicalId: 'tab-5', containerId: 'session-1', anchorLogicalId: 'tab-8', relation: 'after', revision: 3 }],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(afterSummary.fullRenders, 0);
    assert.deepEqual(renderer.moves, [{ logicalId: 'tab-5', beforeLogicalId: 'tab-9' }]);
    assert.deepEqual(view.containers.get('session-1').items.map(item => item.logicalId).slice(4, 10),
        ['tab-4', 'tab-6', 'tab-7', 'tab-8', 'tab-5', 'tab-9']);
});

test('relabel-free group reorder repositions group and children by anchor logical IDs without full re-render', async () => {
    const groupDefs = [
        { kind: 'group', logicalId: 'group-a', name: 'Group A', color: 'blue', children: [
            { logicalId: 'a-1', title: 'A1' }, { logicalId: 'a-2', title: 'A2' }
        ] },
        { kind: 'group', logicalId: 'group-b', name: 'Group B', color: 'red', children: [
            { logicalId: 'b-1', title: 'B1' }
        ] }
    ];
    const { view, renderer, session } = await loadView({ groupDefs, sessionCount: 0 });
    assert.equal(session.transport.messages.some(message => message.limit > 200), false);
    assert.ok([...renderer.rows.keys()].includes('group-a'));
    assert.ok([...renderer.rows.keys()].includes('a-1'));
    assert.ok([...renderer.rows.keys()].includes('b-1'));
    const root = view.containers.get('session-1');
    // Move group-a after group-b; group-b currently is the last root item so after => end.
    root.items = root.items; // structural state owned by view; use delta below
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [{ logicalId: 'group-a', containerId: 'session-1', anchorLogicalId: 'group-b', relation: 'after', revision: 2 }],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.movedRows, 1);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.deepEqual(root.items.map(item => item.logicalId), ['group-b', 'group-a']);
    const movedIds = renderer.moves.map(move => move.logicalId);
    assert.ok(movedIds.includes('group-a') && movedIds.includes('a-1') && movedIds.includes('a-2'));
    assert.equal(movedIds.includes('b-1'), false);
    const order = [...renderer.rows.keys()];
    assert.ok(order.indexOf('group-b') < order.indexOf('b-1'));
    assert.ok(order.indexOf('b-1') < order.indexOf('group-a'));
    assert.ok(order.indexOf('group-a') < order.indexOf('a-1'));
    assert.ok(order.indexOf('a-1') < order.indexOf('a-2'));
});

test('offscreen delta triggers at most one coalesced bounded page refresh and never fetches N items', async () => {
    const big = makeBigSessionTransport({ total: 5000 });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: big.transport.sendMessage,
        windowId: 7,
        renderer,
        pageSize: 100,
        maxCachedItems: 500,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    const initialCacheSize = view.getCachedRowCount();
    assert.equal(initialCacheSize, 100);
    const domBound = Math.ceil(640 / 32) + 1 + 2 * 20;
    assert.ok(view.getDomRowCount() <= domBound, `bounded DOM ${view.getDomRowCount()} <= ${domBound}`);
    big.transport.pageCalls.length = 0;
    renderer.resetCounters();
    for (let index = 0; index < 10; index += 1) {
        view.applyDelta({
            type: 'LOGICAL_NODES_CHANGED',
            windowId: 7,
            sessionId: 'big-s1',
            upserts: [{
                logicalId: `big-${500 + index}`,
                sessionId: 'big-s1',
                kind: 'tab',
                containerId: 'big-s1',
                label: (501 + index) * LABEL_GAP,
                revision: 1,
                url: 'https://big.test/offscreen',
                title: 'Offscreen',
                liveTabIds: []
            }],
            moved: [],
            deleted: [],
            liveChanges: [],
            activeLogicalId: null,
            sessionMeta: null
        });
    }
    assert.equal(big.transport.pageCalls.length, 0, 'debounced/coalesced refresh not fired yet');
    assert.equal(view.getCachedRowCount(), initialCacheSize, 'offscreen nodes are not added to the bounded cache');
    assert.equal(view.getDomRowCount() <= domBound, true);
    await timers.advance(25);
    await settleAsync();
    assert.equal(big.transport.pageCalls.length, 1, 'one coalesced bounded page refresh');
    const refreshRequest = big.transport.pageCalls[0];
    assert.ok(refreshRequest.limit <= 200);
    assert.equal(refreshRequest.limit, 100);
    assert.ok(refreshRequest.anchorLogicalId, 'refresh is anchored to the current viewport row');
    assert.equal(big.transport.messages.some(message => message.type === 'GET_LOGICAL_ITEMS' && message.logicalIds?.length > 500), false);
    assert.equal(view.getCachedRowCount() <= 500, true);
});

test('upsert of a new node inside the loaded window uses targeted insertRow and increments metrics', async () => {
    const { view, renderer } = await loadView({ sessionCount: 5 });
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const newNode = {
        logicalId: 'new-tab',
        sessionId: 'session-1',
        kind: 'tab',
        containerId: 'session-1',
        label: 6 * LABEL_GAP,
        revision: 1,
        url: 'https://example.test/new',
        title: 'New row',
        liveTabIds: []
    };
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [newNode],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.insertedRows, 1);
    assert.equal(summary.fullRenders, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.equal(renderer.inserts.length, 1);
    assert.equal(renderer.inserts[0].row.logicalId, 'new-tab');
    assert.equal(renderer.inserts[0].beforeLogicalId, null);
    assert.equal(renderer.rows.has('new-tab'), true);
    assert.equal(view.rowsByLogicalId.has('new-tab'), true);
});

test('search debounces 200 ms, cancels stale tokens, sends bounded cursor messages, and ignores stale responses', async () => {
    const { view, session, renderer, timers } = await loadView({ sessionCount: 10, pageSize: 100 });
    const searchRequests = [];
    const deferred = [];
    const baseHandler = session.transport.handler;
    session.transport.handler = async message => {
        if (message.type === 'SEARCH_LOGICAL_NODES') {
            searchRequests.push(structuredClone(message));
            let resolve;
            const promise = new Promise(r => { resolve = r; });
            deferred.push({ message: structuredClone(message), resolve });
            return promise;
        }
        return baseHandler(message);
    };
    const searchUpdates = [];
    view.onSearchUpdated = payload => searchUpdates.push(payload);
    view.setLiveOnly(true);
    // Live Only search still renders the matching row once it has a live attachment.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [],
        liveChanges: [{ logicalId: 'tab-1', liveTabIds: [501], revision: 2 }],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.setSearch('alpha') >= 1, true);
    await timers.advance(100);
    view.setSearch('alpha beta');
    await timers.advance(199);
    assert.equal(searchRequests.length, 0, 'debounce restarted after latest input');
    await timers.advance(1);
    assert.equal(searchRequests.length, 1);
    const firstRequest = searchRequests[0];
    assert.equal(firstRequest.query, 'alpha beta');
    assert.equal(firstRequest.cursor, null);
    assert.equal(firstRequest.limit, 100);
    assert.equal(firstRequest.liveOnly, true);
    assert.equal(firstRequest.searchToken, 2);
    assert.equal(firstRequest.containerId, null);
    const firstDraft = deferred.shift();
    // Supersede before the first response resolves; its late response must be ignored.
    view.setSearch('gamma');
    await timers.advance(200);
    assert.equal(searchRequests.length, 2);
    const currentRequest = searchRequests[1];
    assert.equal(currentRequest.query, 'gamma');
    assert.ok(currentRequest.searchToken > firstRequest.searchToken);
    const currentNode = { ...session.nodeById.get('tab-1'), liveTabIds: [] };
    firstDraft.resolve({
        matches: [{ ...session.nodeById.get('tab-0'), liveTabIds: [] }],
        nextCursor: 'stale-cursor',
        searchToken: firstDraft.message.searchToken
    });
    await settleAsync();
    assert.equal(view.getSearchResults().length, 0, 'stale-token response ignored');
    const secondDraft = deferred.shift();
    secondDraft.resolve({
        matches: [currentNode],
        nextCursor: 'cursor-1',
        searchToken: currentRequest.searchToken
    });
    await settleAsync();
    assert.equal(view.isSearchActive(), true);
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-1']);
    assert.equal(searchUpdates.length, 1);
    assert.equal(renderer.rows.has('tab-1'), true);
    assert.ok(view.getDomRowCount() <= 61);

    // Load the next bounded cursor page in the same search mode.
    const morePromise = view.loadMoreSearchResults();
    await settleAsync();
    assert.equal(searchRequests.length, 3);
    const moreRequest = searchRequests[2];
    assert.equal(moreRequest.cursor, 'cursor-1');
    assert.equal(moreRequest.limit, 100);
    assert.equal(moreRequest.searchToken, currentRequest.searchToken);
    const thirdDraft = deferred.shift();
    thirdDraft.resolve({
        matches: [{ ...session.nodeById.get('tab-2'), liveTabIds: [] }],
        nextCursor: null,
        searchToken: moreRequest.searchToken
    });
    await morePromise;
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-1', 'tab-2']);
    assert.equal(session.transport.messages.some(message => message.type === 'GET_LOGICAL_ITEMS'), false);

    // Empty query exits search mode and reloads one bounded viewport page by anchor/cursor.
    session.transport.pageCalls.length = 0;
    view.setSearch('');
    await settleAsync();
    assert.equal(view.isSearchActive(), false);
    assert.equal(session.transport.pageCalls.length, 1);
    assert.ok(session.transport.pageCalls[0].limit <= 200);
    assert.ok(session.transport.pageCalls[0].anchorLogicalId || session.transport.pageCalls[0].direction);
});

test('50,000-item session stays bounded across pages, 50,000 offscreen deltas, and middle/bottom region seeks', async () => {
    const big = makeBigSessionTransport({ total: 50000 });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: big.transport.sendMessage,
        windowId: 7,
        renderer,
        pageSize: 100,
        maxCachedItems: 300,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    const domBound = Math.ceil(640 / 32) + 1 + 2 * 20;
    assert.ok(view.getCachedRowCount() <= 300);
    assert.ok(view.getDomRowCount() <= domBound, `bounded DOM ${view.getDomRowCount()} <= ${domBound}`);
    // Load several cursor pages near the top to exercise buffer trimming beyond the cache cap.
    for (let page = 0; page < 6; page += 1) {
        const loaded = await view.loadPage('next');
        assert.ok(loaded);
        assert.ok(view.getCachedRowCount() <= 300, `cache ${view.getCachedRowCount()} <= 300 after page ${page}`);
        assert.ok(view.getDomRowCount() <= domBound, `DOM ${view.getDomRowCount()} <= ${domBound}`);
    }
    assert.ok(big.transport.pageCalls.every(call => call.limit <= 200));
    assert.ok(big.transport.pageCalls.some(call => call.afterLabel !== undefined), 'next pages use afterLabel cursor');
    // Simulate 50,000 offscreen delta upserts; no offscreen nodes enter the bounded cache or DOM.
    big.transport.pageCalls.length = 0;
    const batch = [];
    for (let index = 0; index < 50000; index += 1) {
        batch.push({
            logicalId: `delta-${index}`,
            sessionId: 'big-s1',
            kind: 'tab',
            containerId: 'big-s1',
            label: (index + 1) * LABEL_GAP,
            revision: 1,
            url: `https://big.test/delta/${index}`,
            title: `Delta ${index}`,
            liveTabIds: []
        });
        if (batch.length === 500) {
            view.applyDelta({
                type: 'LOGICAL_NODES_CHANGED',
                windowId: 7,
                sessionId: 'big-s1',
                upserts: batch.splice(0),
                moved: [],
                deleted: [],
                liveChanges: [],
                activeLogicalId: null,
                sessionMeta: null
            });
        }
    }
    assert.ok(view.getCachedRowCount() <= 300, `cache bounded after 50k deltas: ${view.getCachedRowCount()}`);
    assert.ok(view.getDomRowCount() <= domBound);
    // A middle scroll jump seeks with a single bounded label-cursor page request.
    big.transport.pageCalls.length = 0;
    const middleRow = 25000;
    renderer.viewport.scrollTop = middleRow * 32;
    view.handleViewportScroll({ scrollTop: middleRow * 32, height: 640 });
    await settleAsync();
    await settleAsync();
    assert.ok(big.transport.pageCalls.length >= 1 && big.transport.pageCalls.length <= 2, `bounded middle requests: ${big.transport.pageCalls.length}`);
    assert.ok(big.transport.pageCalls.every(call => call.limit <= 200));
    assert.ok(big.transport.pageCalls.some(call => typeof call.afterLabel === 'number' && call.afterLabel > 0), 'middle seek uses afterLabel cursor');
    assert.ok(view.getDomRowCount() <= domBound, `DOM ${view.getDomRowCount()} <= ${domBound}`);
    // A bottom scroll jump seeks the container end with one bounded reverse page request.
    big.transport.pageCalls.length = 0;
    renderer.viewport.scrollTop = (50000 - 1) * 32;
    view.handleViewportScroll({ scrollTop: (50000 - 1) * 32, height: 640 });
    await settleAsync();
    await settleAsync();
    assert.ok(big.transport.pageCalls.length >= 1 && big.transport.pageCalls.length <= 2);
    assert.ok(big.transport.pageCalls.every(call => call.limit <= 200));
    assert.ok(big.transport.pageCalls.some(call => call.direction === 'prev'), 'bottom seek uses reverse bounded page');
    assert.ok(view.getDomRowCount() <= domBound, `DOM ${view.getDomRowCount()} <= ${domBound}`);
    assert.equal(big.transport.messages.some(message => message.type === 'GET_LOGICAL_ITEMS' && message.logicalIds?.length > 500), false);
    // No request ever asks for an unbounded page or a full session list.
    assert.ok(big.transport.messages.every(message => message.type !== 'GET_CURRENT_SESSION_STATE'));
    assert.ok(view.getCachedRowCount() <= 300);
});

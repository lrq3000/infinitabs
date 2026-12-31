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
    assert.ok(Number.isSafeInteger(firstRequest.searchToken) && firstRequest.searchToken > 1);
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

// --- Follow-up review regression tests ---

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function makeSwitchableFlatTransport(specs) {
    let currentSessionId = Object.keys(specs)[0];
    const dataBySession = new Map(Object.entries(specs).map(([sessionId, spec]) => {
        const count = spec.count;
        const items = Array.from({ length: count }, (_, index) => ({
            logicalId: `${sessionId}-${index}`,
            sessionId,
            kind: 'tab',
            containerId: sessionId,
            label: (index + 1) * LABEL_GAP,
            revision: 1,
            url: `https://${sessionId}.test/${index}`,
            title: `${sessionId} row ${index}`,
            liveTabIds: []
        }));
        return [sessionId, {
            sessionId,
            name: spec.name ?? sessionId,
            count,
            items,
            byId: new Map(items.map(item => [item.logicalId, item]))
        }];
    }));
    let pageHook = null;
    const transport = new FakeTransport(async message => {
        if (message.type === 'GET_SESSION_META') {
            const data = dataBySession.get(currentSessionId);
            return {
                sessionId: data.sessionId,
                name: data.name,
                lastActiveLogicalId: data.items[0]?.logicalId ?? null,
                logicalTabCount: data.count,
                rootItemCount: data.count,
                activeNativeTabId: null
            };
        }
        if (message.type === 'GET_CONTAINER_PAGE') {
            if (pageHook) {
                const hooked = await pageHook(message);
                if (hooked) return hooked;
            }
            const data = dataBySession.get(message.sessionId);
            if (!data) return { containerId: message.containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 0 };
            const limit = Math.min(200, Math.max(1, Number(message.limit) || 100));
            const page = { containerId: message.containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: data.count };
            if (message.anchorLogicalId) {
                const index = data.items.findIndex(item => item.logicalId === message.anchorLogicalId);
                if (index !== -1) {
                    const beforeTarget = Math.floor(limit / 2);
                    const afterTarget = limit - 1 - beforeTarget;
                    const start = Math.max(0, index - beforeTarget);
                    const end = Math.min(data.count, index + 1 + afterTarget);
                    page.items = data.items.slice(start, end).map(item => ({ ...item, liveTabIds: [] }));
                    page.hasMoreBefore = start > 0;
                    page.hasMoreAfter = end < data.count;
                    return page;
                }
            }
            if (message.direction === 'prev') {
                let endIndex = data.count;
                if (message.beforeLabel !== null && message.beforeLabel !== undefined) {
                    endIndex = data.items.findIndex(item => item.label >= message.beforeLabel);
                    if (endIndex === -1) endIndex = data.count;
                }
                const start = Math.max(0, endIndex - limit);
                page.items = data.items.slice(start, endIndex).map(item => ({ ...item, liveTabIds: [] }));
                page.hasMoreBefore = start > 0;
                page.hasMoreAfter = endIndex < data.count;
                return page;
            }
            let start = 0;
            if (message.afterLabel !== null && message.afterLabel !== undefined) {
                start = data.items.findIndex(item => item.label > message.afterLabel);
                if (start === -1) start = data.count;
            }
            const end = Math.min(data.count, start + limit);
            page.items = data.items.slice(start, end).map(item => ({ ...item, liveTabIds: [] }));
            page.hasMoreBefore = start > 0;
            page.hasMoreAfter = end < data.count;
            return page;
        }
        if (message.type === 'GET_LOGICAL_ITEMS') {
            return { items: message.logicalIds.map(id => dataBySession.get(currentSessionId)?.byId.get(id)).filter(Boolean).map(item => ({ ...item, liveTabIds: [] })) };
        }
        return {};
    });
    return {
        transport,
        switchTo(sessionId) { currentSessionId = sessionId; },
        setPageHook(hook) { pageHook = hook; },
        get currentSessionId() { return currentSessionId; }
    };
}

test('C1: bounded group hydration respects maxCachedItems and fetch budget (5 groups x 20 children, cap 50)', async () => {
    const groupDefs = Array.from({ length: 5 }, (_, groupIndex) => ({
        kind: 'group',
        logicalId: `group-${groupIndex}`,
        name: `Group ${groupIndex}`,
        color: 'blue',
        children: Array.from({ length: 20 }, (_, childIndex) => ({
            logicalId: `g${groupIndex}-c${childIndex}`,
            title: `Group ${groupIndex} child ${childIndex}`
        }))
    }));
    const { view, session, renderer } = await loadView({ groupDefs, sessionCount: 0, pageSize: 100, maxCachedItems: 50 });
    assert.ok(view.getCachedRowCount() <= 50, `cached rows ${view.getCachedRowCount()} <= 50`);
    assert.ok(view.containers.size <= 3, `containers ${view.containers.size} <= 3 (root + 2 hydrated groups)`);
    assert.ok(session.transport.pageCalls.length <= 3, `bounded page fetches ${session.transport.pageCalls.length} <= 3`);
    assert.ok(session.transport.pageCalls.every(call => call.limit <= 50), 'group request limits respect remaining cache budget');
    assert.ok(session.transport.pageCalls.every(call => call.limit <= 200));
    // The first hydrated group's visible children render while the unhydrated groups remain placeholders until scrolled/expanded.
    assert.ok(renderer.rows.has('group-0'));
    assert.ok(renderer.rows.has('g0-c0'));
    assert.ok(view.getDomRowCount() <= 61);
    // Expanding/scrolling later hydrates lazily without exceeding the cap.
    renderer.viewport.scrollTop = 4000;
    view.handleViewportScroll({ scrollTop: 4000, height: 640 });
    await settleAsync();
    await settleAsync();
    assert.ok(view.getCachedRowCount() <= 50, `cache remains bounded after later scroll: ${view.getCachedRowCount()}`);
    assert.ok(view.containers.size <= 4, `containers bounded after later scroll: ${view.containers.size}`);
    // Expanding an unhydrated group loads only that group's bounded slice on demand.
    const containersBeforeExpand = view.containers.size;
    view.setGroupCollapsed('group-4', true);
    await view.setGroupCollapsed('group-4', false);
    assert.ok(view.containers.has('group-4'));
    assert.ok(view.containers.size <= containersBeforeExpand + 1, `expand added at most one container: ${view.containers.size}`);
    assert.ok(view.getCachedRowCount() <= 50, `cache remains bounded after lazy expand: ${view.getCachedRowCount()}`);
    assert.ok(session.transport.pageCalls.length <= 5, `bounded total page fetches after expand: ${session.transport.pageCalls.length}`);
});

test('C2: render window transform uses first rendered absoluteRow plus list top padding', async () => {
    const big = makeBigSessionTransport({ total: 50000 });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: big.transport.sendMessage,
        windowId: 7,
        renderer,
        pageSize: 100,
        maxCachedItems: 2000,
        overscan: 20,
        rowHeight: 32,
        listPaddingTop: 10,
        listPaddingBottom: 10,
        timers
    });
    await view.loadInitial();
    let snapshot = renderer.lastSnapshot;
    assert.equal(snapshot.rows[0].logicalId, 'big-0');
    assert.equal(snapshot.windowTop, 10 + snapshot.rows[0].absoluteRow * 32);
    // Middle seek: viewport scrollTop aligns virtual content coordinates with the 10px top padding.
    renderer.viewport.scrollTop = 25000 * 32;
    view.handleViewportScroll({ scrollTop: 25000 * 32, height: 640 });
    await settleAsync();
    await settleAsync();
    snapshot = renderer.lastSnapshot;
    assert.ok(snapshot.rows.every(row => row.absoluteRow >= 24900 && row.absoluteRow <= 25200), snapshot.rows.map(row => row.absoluteRow));
    assert.equal(snapshot.windowTop, 10 + snapshot.rows[0].absoluteRow * 32, `windowTop ${snapshot.windowTop} matches first row ${snapshot.rows[0].absoluteRow}`);
    const firstPaintedTop = snapshot.windowTop + (25000 - snapshot.rows[0].absoluteRow) * 32;
    const intendedTop = 10 + snapshot.rows.find(row => row.absoluteRow === 25000)?.absoluteRow * 32;
    assert.ok(Math.abs(firstPaintedTop - intendedTop) <= 1, `painted alignment ${firstPaintedTop} vs ${intendedTop}`);
    assert.equal(snapshot.totalHeight, 50000 * 32 + 20, 'total height includes top and bottom list padding once');
});

test('C3: deletion decrements parent childCount once for root, group child, nested group and crossSessionMoveOut', async () => {
    // Root tab deletion.
    const big = makeBigSessionTransport({ total: 50000 });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const rootView = new SidebarSessionView({
        sendMessage: big.transport.sendMessage,
        windowId: 7,
        renderer,
        pageSize: 100,
        maxCachedItems: 2000,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await rootView.loadInitial();
    const initialRootCount = rootView.containers.get('big-s1').childCount;
    assert.equal(initialRootCount, 50000);
    rootView.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 7,
        sessionId: 'big-s1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'big-4', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: { name: 'Big Session', lastActiveLogicalId: 'big-0', logicalTabCount: 49999 }
    });
    assert.equal(rootView.containers.get('big-s1').childCount, 49999);
    assert.equal(renderer.metrics.at(-1).totalHeight, 49999 * 32);

    // crossSessionMoveOut deleted source row uses the same single decrement path.
    rootView.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 7,
        sessionId: 'big-s1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'big-6', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: { name: 'Big Session', lastActiveLogicalId: 'big-0', logicalTabCount: 49998 },
        crossSessionMoveOut: true
    });
    assert.equal(rootView.containers.get('big-s1').childCount, 49998);
    assert.equal(renderer.metrics.at(-1).totalHeight, 49998 * 32);

    // Group child deletion.
    const groupDefs = [{ kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
        { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
    ] }];
    const grouped = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 100 });
    const groupContainer = grouped.view.containers.get('g');
    assert.equal(groupContainer.childCount, 2);
    assert.equal(grouped.view.getLoadedNode('g').childCount, 2);
    grouped.view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'c0', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(groupContainer.childCount, 1);
    assert.equal(grouped.view.getLoadedNode('g').childCount, 1);
    assert.equal(grouped.view.getLoadedNode('g').logicalTabCount, 1);
    assert.equal(grouped.renderer.metrics.at(-1).totalHeight, 2 * 32);

    // Nested group deletion prunes descendants and updates parent counters.
    const nestedDefs = [{ kind: 'group', logicalId: 'outer', name: 'Outer', color: 'blue', children: [
        { kind: 'group', logicalId: 'inner', name: 'Inner', color: 'red', children: [{ logicalId: 'deep', title: 'Deep' }] }
    ] }];
    const nested = await loadView({ groupDefs: nestedDefs, sessionCount: 0, maxCachedItems: 100 });
    assert.equal(nested.view.containers.get('outer').childCount, 1);
    nested.view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'inner', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(nested.view.containers.get('outer').childCount, 0);
    assert.equal(nested.view.getLoadedNode('outer').childCount, 0);
    assert.equal(nested.view.getLoadedNode('outer').logicalTabCount, 0);
    assert.equal(nested.view.rowsByLogicalId.has('inner'), false);
    assert.equal(nested.view.rowsByLogicalId.has('deep'), false);
    assert.equal(nested.view.containers.has('inner'), false);
    assert.equal(nested.renderer.lastSnapshot.totalHeight, 1 * 32, 'only the outer group header row remains');
});

test('I1: authoritative committed/corrective deltas replace optimistic state while pending-journal keeps strict revision guard', async () => {
    const { view, session, renderer } = await loadView({ sessionCount: 10 });
    const baseTab2 = session.nodeById.get('tab-2');
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'pending-journal',
        upserts: [{ ...baseTab2, title: 'Optimistic pending', revision: 2 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('tab-2').title, 'Optimistic pending');
    // Authoritative committed corrective rollback has an older revision (1) and must still replace rev 2 optimistic state.
    const rollback = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'committed',
        corrective: true,
        upserts: [{ ...baseTab2, title: 'Committed rollback', revision: 1 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(rollback.patchedRows, 1);
    assert.equal(view.getLoadedNode('tab-2').title, 'Committed rollback');
    assert.equal(renderer.rows.get('tab-2').node.title, 'Committed rollback');
    // Normal pending-journal older revision stays ignored.
    const stale = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'pending-journal',
        upserts: [{ ...baseTab2, title: 'Stale pending', revision: 1 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(stale.patchedRows, 0);
    assert.equal(view.getLoadedNode('tab-2').title, 'Committed rollback');

    // Optimistic create failed: committed corrective state has no node, so delete removes the optimistic row.
    const created = {
        logicalId: 'new-optimistic',
        sessionId: 'session-1',
        kind: 'tab',
        containerId: 'session-1',
        label: 11 * LABEL_GAP,
        revision: 1,
        url: 'https://example.test/new-optimistic',
        title: 'New optimistic',
        liveTabIds: []
    };
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [created],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('new-optimistic')?.title, 'New optimistic');
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'committed',
        corrective: true,
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'new-optimistic', revision: 0 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('new-optimistic'), null);
    assert.equal(renderer.rows.has('new-optimistic'), false);
    // A stale pending upsert arriving after the authoritative corrective delete cannot resurrect the optimistic row.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'pending-journal',
        upserts: [{ ...created, title: 'Late optimistic', revision: 1 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('new-optimistic'), null);
    assert.equal(renderer.rows.has('new-optimistic'), false);

    // Optimistic delete failed: committed corrective rollback restores the committed node.
    const baseTab3 = session.nodeById.get('tab-3');
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'tab-3', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('tab-3'), null);
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        durabilityState: 'committed',
        corrective: true,
        upserts: [{ ...baseTab3, revision: 1 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getLoadedNode('tab-3').title, baseTab3.title);
    assert.equal(renderer.rows.has('tab-3'), true);
});

test('I2: setLiveOnly reruns active search with fresh token and ignores stale responses', async () => {
    const { view, session, timers } = await loadView({ sessionCount: 5 });
    // tab-1 and tab-3 are live; tab-0, tab-2, tab-4 are not.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [],
        liveChanges: [
            { logicalId: 'tab-1', liveTabIds: [501], revision: 2 },
            { logicalId: 'tab-3', liveTabIds: [503], revision: 2 }
        ],
        activeLogicalId: null,
        sessionMeta: null
    });
    const searchRequests = [];
    const gates = [];
    const baseHandler = session.transport.handler;
    session.transport.handler = async message => {
        if (message.type === 'SEARCH_LOGICAL_NODES') {
            searchRequests.push(structuredClone(message));
            const gate = deferred();
            gates.push({ gate, message: structuredClone(message) });
            return gate.promise;
        }
        return baseHandler(message);
    };
    const updates = [];
    view.onSearchUpdated = payload => updates.push(payload);
    view.setSearch('tab');
    await timers.advance(200);
    assert.equal(searchRequests.length, 1);
    assert.equal(searchRequests[0].liveOnly, false);
    const firstGate = gates.shift();
    const allFive = ['tab-0', 'tab-1', 'tab-2', 'tab-3', 'tab-4'].map(id => ({ ...session.nodeById.get(id), liveTabIds: id === 'tab-1' || id === 'tab-3' ? [501] : [] }));
    firstGate.gate.resolve({ matches: allFive, nextCursor: 'next', searchToken: firstGate.message.searchToken });
    await settleAsync();
    assert.equal(view.getSearchResults().length, 5);
    view.setSearchActiveLogicalId('tab-0');
    assert.equal(view.searchState.activeLogicalId, 'tab-0');

    // Toggling Live Only reruns the active search immediately with a fresh token and cancels the old one.
    view.setLiveOnly(true);
    assert.equal(searchRequests.length, 2, 'Live Only toggle issues a second search request');
    assert.equal(searchRequests[1].liveOnly, true);
    assert.ok(searchRequests[1].searchToken > searchRequests[0].searchToken);
    assert.equal(view.getSearchResults().length, 0, 'old non-live results cleared while filtered rerun is pending');
    assert.equal(view.searchState.activeLogicalId, null);
    const liveOnlyGate = gates.shift();
    // Toggle back before the previous request replying so its response is stale and must be ignored.
    view.setLiveOnly(false);
    assert.equal(searchRequests.length, 3);
    assert.equal(searchRequests[2].liveOnly, false);
    assert.ok(searchRequests[2].searchToken > searchRequests[1].searchToken);
    liveOnlyGate.gate.resolve({ matches: allFive.filter(node => node.logicalId === 'tab-1'), nextCursor: null, searchToken: liveOnlyGate.message.searchToken });
    await settleAsync();
    assert.equal(view.getSearchResults().length, 0, 'stale liveOnly=true response ignored');
    const currentGate = gates.shift();
    const allFiltered = allFive;
    currentGate.gate.resolve({ matches: allFiltered, nextCursor: null, searchToken: currentGate.message.searchToken });
    await settleAsync();
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-0', 'tab-1', 'tab-2', 'tab-3', 'tab-4']);
    // Final Live Only=true request yields only live matches and resets active search navigation.
    view.setLiveOnly(true);
    assert.equal(searchRequests.length, 4);
    assert.equal(searchRequests[3].liveOnly, true);
    const filteredGate = gates.shift();
    const filtered = allFive.filter(node => node.logicalId === 'tab-1' || node.logicalId === 'tab-3');
    filteredGate.gate.resolve({ matches: filtered, nextCursor: null, searchToken: filteredGate.message.searchToken });
    await settleAsync();
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-1', 'tab-3']);
    assert.equal(view.searchState.activeLogicalId, null);
    assert.ok(updates.length >= 3);
});

test('I3: drop-inside-group move appends at end and updates parent/group counters', async () => {
    const groupDefs = [
        { kind: 'tab', logicalId: 't', title: 'T' },
        { kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
            { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
        ] }
    ];
    const { view, renderer } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 100 });
    const root = view.containers.get('session-1');
    const groupContainer = view.containers.get('g');
    assert.deepEqual(root.items.map(item => item.logicalId), ['t', 'g']);
    assert.deepEqual(groupContainer.items.map(item => item.logicalId), ['c0', 'c1']);
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [{ logicalId: 't', containerId: 'g', anchorLogicalId: null, relation: null, revision: 2 }],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(summary.movedRows, 1);
    assert.deepEqual(root.items.map(item => item.logicalId), ['g']);
    assert.deepEqual(groupContainer.items.map(item => item.logicalId), ['c0', 'c1', 't']);
    assert.equal(root.childCount, 1);
    assert.equal(groupContainer.childCount, 3);
    assert.equal(view.getLoadedNode('g').childCount, 3);
    assert.equal(view.getLoadedNode('g').logicalTabCount, 3);
    assert.ok(groupContainer.items[2].label > groupContainer.items[1].label, 'optimistic append label is greater than loaded child labels');
    const renderedIds = [...renderer.rows.keys()];
    assert.deepEqual(renderedIds, ['g', 'c0', 'c1', 't']);
    assert.equal(renderer.metrics.at(-1).totalHeight, 4 * 32);
});

test('I3: drop-inside group with hasMoreAfter stays visible and reloads target container end page', async () => {
    const groupDefs = [
        { kind: 'tab', logicalId: 't', title: 'T' },
        { kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
            { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' },
            { logicalId: 'c2', title: 'C2' }, { logicalId: 'c3', title: 'C3' },
            { logicalId: 'c4', title: 'C4' }
        ] }
    ];
    const session = makeSimpleSession({ groupDefs });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage,
        windowId: 11,
        renderer,
        pageSize: 2,
        maxCachedItems: 100,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    await settleAsync();
    // Root page (limit 2) has [t,g]; group hydration fetched c0,c1 with hasMoreAfter.
    const groupContainer = view.containers.get('g');
    assert.ok(groupContainer, 'group container hydrated lazily');
    assert.deepEqual(groupContainer.items.map(item => item.logicalId), ['c0', 'c1']);
    assert.equal(groupContainer.hasMoreAfter, true);
    // Extend server-side group content to include the moved tab at the true end after the move delta.
    const movedTab = { ...session.nodeById.get('t'), containerId: 'g', label: 8 * LABEL_GAP, revision: 2 };
    const serverGroupItems = [...session.childrenByContainer.get('g'), movedTab].sort((left, right) => left.label - right.label);
    const baseHandler = session.transport.handler;
    const refreshRequests = [];
    let releaseRefresh;
    session.transport.handler = async message => {
        if (message.type === 'GET_CONTAINER_PAGE' && message.containerId === 'g' && message.direction === 'prev') {
            refreshRequests.push(structuredClone(message));
            const gate = deferred();
            releaseRefresh = gate;
            return gate.promise.then(() => ({
                containerId: 'g',
                items: serverGroupItems.slice(-2).map(item => ({ ...item, liveTabIds: [] })),
                hasMoreBefore: true,
                hasMoreAfter: false,
                childCount: serverGroupItems.length
            }));
        }
        if (message.type === 'GET_CONTAINER_PAGE' && message.containerId === 'g') {
            return {
                containerId: 'g',
                items: serverGroupItems.slice(0, Number(message.limit) || 2).map(item => ({ ...item, liveTabIds: [] })),
                hasMoreBefore: false,
                hasMoreAfter: serverGroupItems.length > (Number(message.limit) || 2),
                childCount: serverGroupItems.length
            };
        }
        return baseHandler(message);
    };
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [{ logicalId: 't', containerId: 'g', anchorLogicalId: null, relation: null, revision: 2 }],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    // Row must not disappear while the bounded end-page refresh is pending.
    assert.equal(view.getLoadedNode('t')?.containerId, 'g');
    assert.ok(renderer.lastSnapshot.rows.some(row => row.logicalId === 't'), 'moved row remains rendered optimistically');
    await timers.advance(25);
    await settleAsync();
    assert.ok(refreshRequests.length >= 1, 'target container end page was requested even though group was already loaded');
    assert.ok(refreshRequests.every(request => request.limit <= 200));
    releaseRefresh?.resolve();
    await settleAsync();
    await settleAsync();
    assert.deepEqual(view.containers.get('g').items.map(item => item.logicalId).slice(-2), ['c4', 't']);
    assert.equal(view.getLoadedNode('t').label, 8 * LABEL_GAP);
    assert.equal(serverGroupItems.length, 6);
});

test('I4: overlapping loadInitial is last-init wins at meta and page stages', async () => {
    const specs = {
        s1: { count: 4, name: 'Session 1' },
        s2: { count: 3, name: 'Session 2' }
    };
    const switchable = makeSwitchableFlatTransport(specs);
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: switchable.transport.sendMessage,
        windowId: 9,
        renderer,
        pageSize: 100,
        maxCachedItems: 100,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    const metaBase = switchable.transport.handler;
    const metaGates = [];
    switchable.transport.handler = async message => {
        if (message.type === 'GET_SESSION_META') {
            const gate = deferred();
            metaGates.push({ gate, message: structuredClone(message) });
            return gate.promise.then(result => result);
        }
        return metaBase(message);
    };
    const meta1 = { sessionId: 's1', name: 'Session 1', lastActiveLogicalId: 's1-0', logicalTabCount: 4, rootItemCount: 4, activeNativeTabId: null };
    const meta2 = { sessionId: 's2', name: 'Session 2', lastActiveLogicalId: 's2-0', logicalTabCount: 3, rootItemCount: 3, activeNativeTabId: null };
    const first = view.loadInitial();
    await settleAsync();
    assert.equal(metaGates.length, 1);
    const second = view.loadInitial();
    await settleAsync();
    assert.equal(metaGates.length, 2);
    metaGates[1].gate.resolve(meta2);
    const result2 = await second;
    assert.equal(result2.sessionId, 's2');
    assert.equal(view.getSessionId(), 's2');
    assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2']);
    // Now resolve the superseded first metadata; it must not replace the newer session.
    metaGates[0].gate.resolve(meta1);
    const result1 = await first;
    assert.equal(result1, null);
    assert.equal(view.getSessionId(), 's2');
    assert.equal(view.getMeta().sessionId, 's2');
    assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2']);
    assert.equal(view.rowsByLogicalId.has('s1-0'), false);
    // Page-stage overlap: first page request superseded by a later loadInitial.
    switchable.transport.handler = metaBase;
    const pageBase = switchable.transport.handler;
    let firstPageGate = null;
    switchable.transport.handler = async message => {
        if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && firstPageGate === null) {
            firstPageGate = deferred();
            return firstPageGate.promise;
        }
        if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && firstPageGate) {
            return firstPageGate.promise;
        }
        return pageBase(message);
    };
    switchable.switchTo('s1');
    const firstPageLoad = view.loadInitial();
    // allow GET_SESSION_META and page request to be issued
    await settleAsync();
    await settleAsync();
    assert.ok(firstPageGate, 'first page request gated');
    switchable.switchTo('s2');
    const secondPageLoad = view.loadInitial();
    const secondResult = await secondPageLoad;
    assert.equal(secondResult.sessionId, 's2');
    // Resolve the stale s1 page later.
    firstPageGate.resolve({ containerId: 's1', items: [{ logicalId: 's1-0', sessionId: 's1', kind: 'tab', containerId: 's1', label: LABEL_GAP, revision: 1, url: 'https://s1.test/0', title: 's1 row 0', liveTabIds: [] }], hasMoreBefore: false, hasMoreAfter: false, childCount: 4 });
    const firstResult = await firstPageLoad;
    assert.equal(firstResult, null);
    assert.equal(view.getSessionId(), 's2');
    assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2']);
    assert.equal(view.rowsByLogicalId.has('s1-0'), false);
});

test('I4: stale region seek, loadPage, search-exit reload and viewport refresh are ignored after session switch', async () => {
    // Region seek stale.
    {
        const switchable = makeSwitchableFlatTransport({ s1: { count: 500, name: 'S1' }, s2: { count: 5, name: 'S2' } });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: switchable.transport.sendMessage,
            windowId: 9,
            renderer,
            pageSize: 50,
            maxCachedItems: 500,
            overscan: 20,
            rowHeight: 32,
            timers
        });
        await view.loadInitial();
        let staleGate = null;
        const base = switchable.transport.handler;
        switchable.transport.handler = async message => {
            if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && staleGate === null && (message.afterLabel || message.direction === 'prev')) {
                staleGate = deferred();
                return staleGate.promise.then(() => ({
                    containerId: 's1',
                    items: [{ logicalId: 's1-250', sessionId: 's1', kind: 'tab', containerId: 's1', label: 250 * LABEL_GAP, revision: 1, url: 'https://s1.test/250', title: 'stale s1 250', liveTabIds: [] }],
                    hasMoreBefore: true,
                    hasMoreAfter: true,
                    childCount: 500
                }));
            }
            return base(message);
        };
        view.handleViewportScroll({ scrollTop: 250 * 32, height: 640 });
        await settleAsync();
        assert.ok(staleGate, 'region request gated');
        switchable.switchTo('s2');
        const switched = await view.loadInitial();
        assert.equal(switched.sessionId, 's2');
        staleGate.resolve();
        await settleAsync();
        await settleAsync();
        assert.equal(view.getSessionId(), 's2');
        assert.equal(view.rowsByLogicalId.has('s1-250'), false);
        assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2', 's2-3', 's2-4']);
        assert.equal(view.containers.get('s2')?.childCount, 5);
    }
    // loadPage stale.
    {
        const switchable = makeSwitchableFlatTransport({ s1: { count: 500, name: 'S1' }, s2: { count: 5, name: 'S2' } });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: switchable.transport.sendMessage,
            windowId: 9,
            renderer,
            pageSize: 50,
            maxCachedItems: 500,
            overscan: 20,
            rowHeight: 32,
            timers
        });
        await view.loadInitial();
        let gate = null;
        const base = switchable.transport.handler;
        switchable.transport.handler = async message => {
            if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && message.direction === 'next' && message.afterLabel && gate === null) {
                gate = deferred();
                return gate.promise.then(() => ({
                    containerId: 's1',
                    items: [{ logicalId: 's1-stale-paged', sessionId: 's1', kind: 'tab', containerId: 's1', label: 1000 * LABEL_GAP, revision: 1, url: 'https://s1.test/stale', title: 'stale s1 page', liveTabIds: [] }],
                    hasMoreBefore: true,
                    hasMoreAfter: false,
                    childCount: 501
                }));
            }
            return base(message);
        };
        const staleLoad = view.loadPage('next');
        await settleAsync();
        assert.ok(gate, 'loadPage gated');
        switchable.switchTo('s2');
        await view.loadInitial();
        gate.resolve();
        await staleLoad;
        await settleAsync();
        assert.equal(view.getSessionId(), 's2');
        assert.equal(view.rowsByLogicalId.has('s1-stale-paged'), false);
        assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2', 's2-3', 's2-4']);
        assert.equal(view.containers.get('s2')?.childCount, 5);
    }
    // Search-exit reload stale.
    {
        const switchable = makeSwitchableFlatTransport({ s1: { count: 50, name: 'S1' }, s2: { count: 5, name: 'S2' } });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: switchable.transport.sendMessage,
            windowId: 9,
            renderer,
            pageSize: 20,
            maxCachedItems: 500,
            overscan: 20,
            rowHeight: 32,
            timers
        });
        await view.loadInitial();
        const base = switchable.transport.handler;
        switchable.transport.handler = async message => {
            if (message.type === 'SEARCH_LOGICAL_NODES') {
                return { matches: [{ ...(message.sessionId === 's1' ? { logicalId: 's1-3', sessionId: 's1', kind: 'tab', containerId: 's1', label: 4 * LABEL_GAP, revision: 1, url: 'https://s1.test/3', title: 's1 row 3', liveTabIds: [] } : null) }].filter(Boolean), nextCursor: null, searchToken: message.searchToken };
            }
            return base(message);
        };
        view.setSearch('row');
        await timers.advance(200);
        await settleAsync();
        assert.equal(view.isSearchActive(), true);
        let gate = null;
        switchable.transport.handler = async message => {
            if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && message.anchorLogicalId && gate === null) {
                gate = deferred();
                return gate.promise.then(() => ({ containerId: 's1', items: [{ logicalId: 's1-stale-exit', sessionId: 's1', kind: 'tab', containerId: 's1', label: 4 * LABEL_GAP, revision: 1, url: 'https://s1.test/x', title: 'stale exit', liveTabIds: [] }], hasMoreBefore: false, hasMoreAfter: true, childCount: 50 }));
            }
            return base(message);
        };
        view.setSearch('');
        await settleAsync();
        assert.ok(gate, 'search exit reload gated');
        switchable.switchTo('s2');
        await view.loadInitial();
        gate.resolve();
        await settleAsync();
        await settleAsync();
        assert.equal(view.getSessionId(), 's2');
        assert.equal(view.rowsByLogicalId.has('s1-stale-exit'), false);
        assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2', 's2-3', 's2-4']);
        assert.equal(view.containers.get('s2')?.childCount, 5);
    }
    // Viewport refresh stale.
    {
        const switchable = makeSwitchableFlatTransport({ s1: { count: 500, name: 'S1' }, s2: { count: 5, name: 'S2' } });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: switchable.transport.sendMessage,
            windowId: 9,
            renderer,
            pageSize: 50,
            maxCachedItems: 500,
            overscan: 20,
            rowHeight: 32,
            timers
        });
        await view.loadInitial();
        let gate = null;
        const base = switchable.transport.handler;
        switchable.transport.handler = async message => {
            if (message.type === 'GET_CONTAINER_PAGE' && message.sessionId === 's1' && message.anchorLogicalId && gate === null) {
                gate = deferred();
                return gate.promise.then(() => ({ containerId: 's1', items: [{ logicalId: 's1-stale-refresh', sessionId: 's1', kind: 'tab', containerId: 's1', label: 2 * LABEL_GAP, revision: 1, url: 'https://s1.test/ref', title: 'stale refresh', liveTabIds: [] }], hasMoreBefore: false, hasMoreAfter: true, childCount: 500 }));
            }
            return base(message);
        };
        view.applyDelta({
            type: 'LOGICAL_NODES_CHANGED',
            windowId: 9,
            sessionId: 's1',
            upserts: [{ logicalId: 's1-499', sessionId: 's1', kind: 'tab', containerId: 's1', label: 50000 * LABEL_GAP, revision: 1, url: 'https://s1.test/offscreen', title: 'offscreen', liveTabIds: [] }],
            moved: [],
            deleted: [],
            liveChanges: [],
            activeLogicalId: null,
            sessionMeta: null
        });
        await timers.advance(25);
        await settleAsync();
        assert.ok(gate, 'viewport refresh gated');
        switchable.switchTo('s2');
        await view.loadInitial();
        gate.resolve();
        await settleAsync();
        await settleAsync();
        assert.equal(view.getSessionId(), 's2');
        assert.equal(view.rowsByLogicalId.has('s1-stale-refresh'), false);
        assert.deepEqual([...renderer.rows.keys()].sort(), ['s2-0', 's2-1', 's2-2', 's2-3', 's2-4']);
        assert.equal(view.containers.get('s2')?.childCount, 5);
    }
});

test('I5: deep loadInitial anchor and revealLogicalId use bounded label rank estimates and render target', async () => {
    // loadInitial deep anchor.
    {
        const big = makeBigSessionTransport({ total: 50000 });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: big.transport.sendMessage,
            windowId: 7,
            renderer,
            pageSize: 100,
            maxCachedItems: 1000,
            overscan: 20,
            rowHeight: 32,
            listPaddingTop: 10,
            listPaddingBottom: 10,
            timers
        });
        const meta = await view.loadInitial({ anchorLogicalId: 'big-25000' });
        assert.equal(meta.sessionId, 'big-s1');
        const anchorRequest = big.transport.pageCalls[0];
        assert.equal(anchorRequest.anchorLogicalId, 'big-25000');
        assert.ok(renderer.rows.has('big-25000'), 'deep anchor row is rendered');
        const renderedAnchor = renderer.lastSnapshot.rows.find(row => row.logicalId === 'big-25000');
        assert.ok(renderedAnchor);
        assert.ok(Math.abs(renderedAnchor.absoluteRow - 25000) <= 2, `anchor absoluteRow ${renderedAnchor.absoluteRow} close to 25000`);
        assert.ok(renderer.lastSnapshot.windowTop === 10 + renderer.lastSnapshot.rows[0].absoluteRow * 32);
        assert.ok(renderer.viewport.scrollTop > 24000 * 32, 'scroll position reflects deep anchor not top');
        assert.ok(view.getDomRowCount() <= 61);
    }
    // revealLogicalId deep tab.
    {
        const big = makeBigSessionTransport({ total: 50000 });
        const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
        const timers = new FakeTimers();
        const view = new SidebarSessionView({
            sendMessage: big.transport.sendMessage,
            windowId: 7,
            renderer,
            pageSize: 100,
            maxCachedItems: 1000,
            overscan: 20,
            rowHeight: 32,
            listPaddingTop: 10,
            listPaddingBottom: 10,
            timers
        });
        await view.loadInitial();
        const revealed = await view.revealLogicalId('big-25000');
        assert.equal(revealed, true);
        assert.ok(renderer.rows.has('big-25000'));
        const anchorRequest = big.transport.pageCalls.find(call => call.anchorLogicalId === 'big-25000');
        assert.ok(anchorRequest, 'reveal requested paragraph page around target');
        assert.ok(Math.abs(view.rootWindowStartRow - 24950) <= 3, `rootWindowStartRow ${view.rootWindowStartRow} reflects deep rank estimate`);
        const renderedAnchor = renderer.lastSnapshot.rows.find(row => row.logicalId === 'big-25000');
        assert.ok(renderedAnchor);
        assert.ok(Math.abs(renderedAnchor.absoluteRow - 25000) <= 2);
        // Subsequent region jump uses the corrected rank estimate to compute a label near 40,000.
        big.transport.pageCalls.length = 0;
        renderer.viewport.scrollTop = 40000 * 32;
        view.handleViewportScroll({ scrollTop: 40000 * 32, height: 640 });
        await settleAsync();
        await settleAsync();
        assert.ok(big.transport.pageCalls.length >= 1);
        const afterLabel = big.transport.pageCalls[0].afterLabel;
        assert.ok(afterLabel >= 39900 * LABEL_GAP && afterLabel <= 40100 * LABEL_GAP, `afterLabel ${afterLabel} near 40000 rows`);
    }
});

test('I6: deleting a group prunes descendant rows and containers without leaking caches', async () => {
    const groupDefs = [{ kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
        { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
    ] }];
    const { view, renderer } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 100 });
    assert.ok(view.rowsByLogicalId.has('g'));
    assert.ok(view.rowsByLogicalId.has('c0'));
    assert.ok(view.rowsByLogicalId.has('c1'));
    assert.ok(view.containers.has('g'));
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'g', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: { name: 'Fake Session', lastActiveLogicalId: null, logicalTabCount: 0 }
    });
    assert.equal(view.rowsByLogicalId.has('g'), false);
    assert.equal(view.rowsByLogicalId.has('c0'), false);
    assert.equal(view.rowsByLogicalId.has('c1'), false);
    assert.equal(view.containers.has('g'), false);
    assert.equal(view.getCachedRowCount(), 0);
    assert.equal(view.getDomRowCount(), 0);
    assert.equal(renderer.lastSnapshot.rows.length, 0);
    // Repeated group deletion cannot accumulate orphan cache entries.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'g', revision: 3 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(view.getCachedRowCount(), 0);
    assert.equal(view.containers.size, 1, 'only the root container remains');
});

test('minors: missing session clears state instead of synthesizing metadata; group insert counter and unknown delete estimate update', async () => {
    // Explicit missing sessionId must not synthesize Empty Session metadata.
    const missingTransport = new FakeTransport(async message => {
        if (message.type === 'GET_SESSION_META') return null;
        return {};
    });
    const missingRenderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const missingView = new SidebarSessionView({
        sendMessage: missingTransport.sendMessage,
        windowId: 5,
        renderer: missingRenderer,
        pageSize: 100,
        maxCachedItems: 100,
        overscan: 20,
        rowHeight: 32,
        timers: new FakeTimers()
    });
    const missingMeta = await missingView.loadInitial({ sessionId: 'missing-session' });
    assert.equal(missingMeta, null);
    assert.equal(missingView.getSessionId(), null);
    assert.equal(missingView.getMeta(), null);
    assert.equal(missingRenderer.lastSnapshot.rows.length, 0);
    assert.match(missingRenderer.lastSnapshot.emptyMessage ?? '', /No session active/);
    // Load a real session then clearSession clears rows/meta/containers.
    const loaded = await loadView({ sessionCount: 5 });
    assert.ok(loaded.view.getCachedRowCount() > 0);
    loaded.view.clearSession();
    assert.equal(loaded.view.getSessionId(), null);
    assert.equal(loaded.view.getMeta(), null);
    assert.equal(loaded.view.getActiveLogicalId(), null);
    assert.equal(loaded.view.getCachedRowCount(), 0);
    assert.equal(loaded.view.containers.size, 0);
    assert.equal(loaded.renderer.lastSnapshot.rows.length, 0);
    assert.match(loaded.renderer.lastSnapshot.emptyMessage ?? '', /No session active/);
    // Adding a child inside a loaded group updates both container and parent group node counters.
    const groupDefs = [{ kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
        { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
    ] }];
    const grouped = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 100 });
    grouped.view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [{
            logicalId: 'c2',
            sessionId: 'session-1',
            kind: 'tab',
            containerId: 'g',
            label: 2.5 * LABEL_GAP,
            revision: 1,
            url: 'https://example.test/c2',
            title: 'C2',
            liveTabIds: []
        }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.equal(grouped.view.containers.get('g').childCount, 3);
    assert.equal(grouped.view.getLoadedNode('g').childCount, 3);
    assert.equal(grouped.renderer.metrics.at(-1).totalHeight, 4 * 32);
    // Deleting an offscreen uncached row adjusts the bounded total estimate and spacer height.
    const big = makeBigSessionTransport({ total: 50000 });
    const bigRenderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const bigView = new SidebarSessionView({
        sendMessage: big.transport.sendMessage,
        windowId: 7,
        renderer: bigRenderer,
        pageSize: 100,
        maxCachedItems: 2000,
        overscan: 20,
        rowHeight: 32,
        timers: new FakeTimers()
    });
    await bigView.loadInitial();
    assert.equal(bigView.containers.get('big-s1').childCount, 50000);
    bigView.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 7,
        sessionId: 'big-s1',
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'big-49999', revision: 2 }],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: { name: 'Big Session', lastActiveLogicalId: 'big-0', logicalTabCount: 49999 }
    });
    assert.equal(bigView.containers.get('big-s1').childCount, 49999);
    assert.equal(bigRenderer.metrics.at(-1).totalHeight, 49999 * 32);
});

test('minor: live search result membership updates when a matching row is renamed and schedules rerun', async () => {
    const { view, session, timers } = await loadView({ sessionCount: 5 });
    const searchRequests = [];
    const gates = [];
    const baseHandler = session.transport.handler;
    session.transport.handler = async message => {
        if (message.type === 'SEARCH_LOGICAL_NODES') {
            searchRequests.push(structuredClone(message));
            const gate = deferred();
            gates.push({ gate, message: structuredClone(message) });
            return gate.promise;
        }
        return baseHandler(message);
    };
    view.setSearch('Alpha');
    await timers.advance(200);
    assert.equal(searchRequests.length, 1);
    const first = gates.shift();
    first.gate.resolve({
        matches: [
            { ...session.nodeById.get('tab-0'), title: 'Alpha zero', liveTabIds: [] },
            { ...session.nodeById.get('tab-1'), title: 'Alpha one', liveTabIds: [] }
        ],
        nextCursor: null,
        searchToken: first.message.searchToken
    });
    await settleAsync();
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-0', 'tab-1']);
    view.setSearchActiveLogicalId('tab-1');
    // Renaming the matching tab so it no longer matches removes it from live search results immediately.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 11,
        sessionId: 'session-1',
        upserts: [{ ...session.nodeById.get('tab-1'), title: 'Renamed away', revision: 2 }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-0']);
    assert.equal(view.searchState.activeLogicalId, null);
    // The authoritative paged search rerun is debounced with a fresh cancellation token.
    await timers.advance(200);
    assert.equal(searchRequests.length, 2);
    const second = gates.shift();
    assert.ok(second.message.searchToken > first.message.searchToken);
    assert.equal(second.message.query, 'Alpha');
    second.gate.resolve({
        matches: [{ ...session.nodeById.get('tab-0'), title: 'Alpha zero', liveTabIds: [] }],
        nextCursor: null,
        searchToken: second.message.searchToken
    });
    await settleAsync();
    assert.deepEqual(view.getSearchResults().map(node => node.logicalId), ['tab-0']);
});

test('minor: viewport refresh queues a follow-up when a delta arrives during an in-flight refresh', async () => {
    const switchable = makeSwitchableFlatTransport({ s1: { count: 500, name: 'S1' } });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: switchable.transport.sendMessage,
        windowId: 9,
        renderer,
        pageSize: 50,
        maxCachedItems: 500,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    const base = switchable.transport.handler;
    const refreshGates = [];
    switchable.transport.handler = async message => {
        if (message.type === 'GET_CONTAINER_PAGE' && message.anchorLogicalId) {
            const gate = deferred();
            refreshGates.push({ gate, message: structuredClone(message) });
            return gate.promise.then(() => base({ ...message, anchorLogicalId: undefined, direction: 'next', limit: 50, afterLabel: 0 }));
        }
        return base(message);
    };
    const offscreenDelta = suffix => view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED',
        windowId: 9,
        sessionId: 's1',
        upserts: [{
            logicalId: `s1-off-${suffix}`,
            sessionId: 's1',
            kind: 'tab',
            containerId: 's1',
            label: (500 + suffix) * LABEL_GAP,
            revision: 1,
            url: `https://s1.test/off${suffix}`,
            title: `off ${suffix}`,
            liveTabIds: []
        }],
        moved: [],
        deleted: [],
        liveChanges: [],
        activeLogicalId: null,
        sessionMeta: null
    });
    offscreenDelta(1);
    await timers.advance(25);
    await settleAsync();
    assert.equal(refreshGates.length, 1);
    offscreenDelta(2);
    assert.equal(view.refreshQueued, true, 'delta during in-flight refresh sets refreshQueued');
    refreshGates[0].gate.resolve();
    await settleAsync();
    await timers.advance(25);
    await settleAsync();
    assert.equal(refreshGates.length, 2, 'queued follow-up refresh ran after first completed');
    refreshGates[1].gate.resolve();
    await settleAsync();
    assert.equal(view.refreshInFlight, false);
    assert.equal(view.refreshQueued, false);
});

// --- Fix3 review findings: group hydration/viewport, bounds, delta counters and reconciliation ---

function makeGroupedDefs(groupCount, childrenPerGroup) {
    return Array.from({ length: groupCount }, (_, groupIndex) => ({
        kind: 'group',
        logicalId: `grp-${groupIndex}`,
        name: `Group ${groupIndex}`,
        color: 'blue',
        children: Array.from({ length: childrenPerGroup }, (_, childIndex) => ({
            logicalId: `grp-${groupIndex}-c${childIndex}`,
            title: `Group ${groupIndex} child ${childIndex}`
        }))
    }));
}

test('F1: scrolling deep into 100x20 grouped session hydrates visible groups and never renders Empty Session', async () => {
    const { view, renderer, session } = await loadView({
        groupDefs: makeGroupedDefs(100, 20),
        sessionCount: 0,
        pageSize: 100,
        maxCachedItems: 2000
    });
    assert.equal(view.getMeta().rootItemCount, 100);
    assert.equal(view.getDomRowCount() <= 62, true);
    const initialCached = view.getCachedRowCount();
    assert.ok(initialCached <= 100 + 2 * 20, `initial cached ${initialCached} only two hydrated groups`);
    const initialFetches = session.transport.pageCalls.length;
    assert.ok(initialFetches <= 3, `initial fetches ${initialFetches} <= root + 2 groups`);
    const promise = view.handleViewportScroll({ scrollTop: 1000 * 32, height: 640 });
    await promise;
    await settleAsync();
    const rows = view.getRenderedRows();
    assert.ok(rows.length > 0, 'deep grouped scroll rendered rows');
    assert.ok(rows.every(row => row.logicalId && Number.isSafeInteger(row.absoluteRow)));
    assert.ok(rows.some(row => /^grp-\d+-c\d+$/.test(row.logicalId)), 'visible group children hydrated');
    assert.equal(renderer.lastSnapshot.emptyMessage, null, 'valid grouped session never shows Empty Session while hydrated');
    assert.ok(view.getDomRowCount() <= 62, `DOM bound ${view.getDomRowCount()} <= 62`);
    assert.equal(view.getCachedRowCount() <= 2000, true);
    assert.ok(view.containers.size <= 8, `containers bounded ${view.containers.size}`);
    // 10x20 variant at row 150.
    const small = await loadView({ groupDefs: makeGroupedDefs(10, 20), sessionCount: 0, pageSize: 100, maxCachedItems: 2000 });
    await small.view.handleViewportScroll({ scrollTop: 150 * 32, height: 640 });
    await settleAsync();
    assert.ok(small.view.getRenderedRows().some(row => /^grp-\d+-c\d+$/.test(row.logicalId)), '10x20 deep scroll rows');
    assert.equal(small.renderer.lastSnapshot.emptyMessage, null);
});

test('F1: arrow click on unhydrated expanded group hydrates instead of collapsing it; hydrated collapse still works', async () => {
    const { view, renderer } = await loadView({ groupDefs: makeGroupedDefs(5, 20), sessionCount: 0, maxCachedItems: 500 });
    assert.equal(view.containers.has('grp-4'), false);
    assert.equal(view.isGroupCollapsed('grp-4'), false);
    // Scroll the viewport to the unhydrated group header position so its hydrated children fall in the window.
    renderer.viewport.scrollTop = 4 * 21 * 32;
    await view.toggleGroupCollapsed('grp-4');
    await settleAsync();
    assert.equal(view.isGroupCollapsed('grp-4'), false, 'first click hydrated without collapsing');
    assert.ok(view.containers.has('grp-4'), 'group-4 container fetched');
    assert.ok(renderer.rows.has('grp-4-c0'), 'child row rendered after hydration');
    await view.setGroupCollapsed('grp-4', true);
    assert.equal(view.isGroupCollapsed('grp-4'), true);
    assert.equal(renderer.rows.has('grp-4-c0'), false);
    await view.setGroupCollapsed('grp-4', false);
    assert.ok(renderer.rows.has('grp-4-c0'));
});

test('F2: containers stay bounded across region seeks for zero-child groups and mixed groups', async () => {
    const zeroDefs = Array.from({ length: 400 }, (_, index) => ({
        kind: 'group', logicalId: `zero-${index}`, name: `Zero ${index}`, color: 'blue', children: []
    }));
    const zero = await loadView({ groupDefs: zeroDefs, sessionCount: 0, pageSize: 100, maxCachedItems: 300 });
    assert.equal(zero.view.containers.size, 1, 'zero-child groups never create empty container shells');
    for (const row of [150, 320, 600, 900]) {
        await zero.view.handleViewportScroll({ scrollTop: row * 32, height: 640 });
        await settleAsync();
        assert.ok(zero.view.containers.size <= 2, `zero-child containers bounded after row ${row}: ${zero.view.containers.size}`);
        assert.ok(zero.view.getCachedRowCount() <= 300);
    }
    // Groups interspersed with batches of root tabs: repeated seeks prune unreachable group containers.
    const defs = [];
    for (let block = 0; block < 8; block += 1) {
        for (let tab = 0; tab < 20; tab += 1) defs.push({ kind: 'tab', logicalId: `rt-${block}-${tab}`, title: `RT ${block}-${tab}` });
        defs.push({ kind: 'group', logicalId: `ig-${block}`, name: `IG ${block}`, color: 'red', children: [
            { logicalId: `ig-${block}-c0`, title: `IG child ${block}` }
        ] });
    }
    const mixed = await loadView({ groupDefs: defs, sessionCount: 0, pageSize: 100, maxCachedItems: 300 });
    const mixedContainerCap = Math.ceil(100 / 20) + 4;
    for (const row of [10, 60, 110, 160, 90, 30, 5]) {
        await mixed.view.handleViewportScroll({ scrollTop: row * 32, height: 640 });
        await settleAsync();
        assert.ok(mixed.view.containers.size <= mixedContainerCap, `mixed group containers bounded after row ${row}: ${mixed.view.containers.size}`);
        assert.ok(mixed.view.getCachedRowCount() <= 300, `cache bounded after row ${row}`);
    }
});

test('F3: relabel upsert of an existing loaded row keeps container/group counts unchanged', async () => {
    const { view } = await loadView({ sessionCount: 10 });
    const root = view.containers.get('session-1');
    assert.equal(root.childCount, 10);
    const original = view.getLoadedNode('tab-5');
    const newLabel = 3 * LABEL_GAP + Math.floor(LABEL_GAP / 2);
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        upserts: [{ ...original, label: newLabel, revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(root.childCount, 10, 'relabel existing row must not increment root childCount');
    assert.deepEqual(root.items.map(item => item.logicalId), ['tab-0', 'tab-1', 'tab-2', 'tab-5', 'tab-3', 'tab-4', 'tab-6', 'tab-7', 'tab-8', 'tab-9']);
    // Group child relabel preserves group/root counts as well.
    const grouped = await loadView({ groupDefs: [{ kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
        { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
    ] }], sessionCount: 0 });
    const gContainer = grouped.view.containers.get('g');
    const gNode = grouped.view.getLoadedNode('g');
    const c0 = grouped.view.getLoadedNode('c0');
    grouped.view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        upserts: [{ ...c0, label: 3 * LABEL_GAP, revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(gContainer.childCount, 2);
    assert.equal(grouped.view.getLoadedNode('g').childCount, 2);
    assert.equal(grouped.view.containers.get('session-1').childCount, 1);
    assert.equal(gNode.childCount, 2);
});

test('F4: authoritative committed cross-container rollback reinserts node into its old group container', async () => {
    const { view, renderer } = await loadView({
        groupDefs: [
            { kind: 'tab', logicalId: 't0', title: 'T0' },
            { kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children: [
                { logicalId: 'c0', title: 'C0' }, { logicalId: 'c1', title: 'C1' }
            ] }
        ],
        sessionCount: 0
    });
    const root = view.containers.get('session-1');
    const gContainer = view.containers.get('g');
    assert.deepEqual(root.items.map(i => i.logicalId), ['t0', 'g']);
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'pending-journal',
        upserts: [], moved: [{ logicalId: 'c0', containerId: 'session-1', anchorLogicalId: 't0', relation: 'after', revision: 2 }],
        deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.deepEqual(root.items.map(i => i.logicalId), ['t0', 'c0', 'g']);
    assert.deepEqual(gContainer.items.map(i => i.logicalId), ['c1']);
    const committedC0 = structuredClone(gContainer.items[0]); // placeholder replaced below
    const originalC0 = { ...view.getLoadedNode('c0'), containerId: 'g', revision: 1, label: 2 * LABEL_GAP };
    // Restore the committed corrective node into the old group container with its older revision.
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed', corrective: true,
        upserts: [originalC0], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.deepEqual(root.items.map(i => i.logicalId), ['t0', 'g']);
    assert.deepEqual(gContainer.items.map(i => i.logicalId), ['c0', 'c1']);
    assert.equal(view.getLoadedNode('c0').containerId, 'g');
    assert.equal(root.childCount, 2);
    assert.equal(view.getLoadedNode('g').childCount, 2);
    assert.equal(view.getLoadedNode('g').logicalTabCount, 2);
    assert.equal(renderer.rows.has('c0'), true);
    assert.ok(renderer.lastSnapshot.rows.some(row => row.logicalId === 'c0' && row.containerId === 'g'));
});

test('F5: collapsing an outer group hides nested group child counts from total row estimate', async () => {
    const { view, renderer } = await loadView({
        groupDefs: [{
            kind: 'group', logicalId: 'outer', name: 'Outer', color: 'blue', children: [{
                kind: 'group', logicalId: 'inner', name: 'Inner', color: 'red', children: [
                    { logicalId: 'd0', title: 'D0' }, { logicalId: 'd1', title: 'D1' },
                    { logicalId: 'd2', title: 'D2' }, { logicalId: 'd3', title: 'D3' }, { logicalId: 'd4', title: 'D4' }
                ]
            }]
        }],
        sessionCount: 0
    });
    assert.equal(renderer.lastSnapshot.totalRows, 7);
    await view.setGroupCollapsed('outer', true);
    assert.deepEqual([...renderer.rows.keys()], ['outer']);
    assert.equal(renderer.lastSnapshot.totalRows, 1);
    assert.equal(renderer.lastSnapshot.totalHeight, 32);
});

test('F6: real two-delta envelope reconciles root-only and mixed-root delete counts without scanning', async () => {
    const big = makeBigSessionTransport({ total: 50000 });
    const bigRenderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const bigView = new SidebarSessionView({
        sendMessage: big.transport.sendMessage, windowId: 7, renderer: bigRenderer,
        pageSize: 100, maxCachedItems: 2000, overscan: 20, rowHeight: 32,
        listPaddingTop: 10, listPaddingBottom: 10, timers: new FakeTimers()
    });
    await bigView.loadInitial();
    big.meta.logicalTabCount = 49999;
    big.meta.rootItemCount = 49999;
    bigView.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 7, sessionId: 'big-s1', upserts: [], moved: [],
        deleted: [{ logicalId: 'big-49999', revision: 2 }], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    bigView.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 7, sessionId: 'big-s1', upserts: [], moved: [], deleted: [], liveChanges: [],
        activeLogicalId: null, sessionMeta: { logicalTabCount: 49999 }
    });
    await settleAsync();
    assert.equal(bigView.containers.get('big-s1').childCount, 49999);
    assert.equal(bigView.lastTotalHeight, 49999 * 32 + 20);
    // Mixed root (root tabs + groups): rootItemCount is reconciled through bounded GET_SESSION_META, not logicalTabCount.
    const defs = [];
    for (let index = 0; index < 120; index += 1) {
        if (index === 5) {
            defs.push({ kind: 'group', logicalId: 'mx-g', name: 'MX Group', color: 'red', children: [
                { logicalId: 'mx-c', title: 'MX child' }
            ] });
        } else {
            defs.push({ kind: 'tab', logicalId: `mx-${index}`, title: `MX ${index}` });
        }
    }
    const session = makeSimpleSession({ groupDefs: defs });
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage, windowId: 11, renderer,
        pageSize: 100, maxCachedItems: 500, overscan: 20, rowHeight: 32,
        listPaddingTop: 10, listPaddingBottom: 10, timers: new FakeTimers()
    });
    await view.loadInitial();
    assert.equal(view.containers.get('session-1').childCount, 120);
    const initialHeight = view.lastTotalHeight;
    session.meta.logicalTabCount = 119;
    session.meta.rootItemCount = 119;
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', upserts: [], moved: [],
        deleted: [{ logicalId: 'mx-110', revision: 2 }], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', upserts: [], moved: [], deleted: [], liveChanges: [],
        activeLogicalId: null, sessionMeta: { logicalTabCount: 119 }
    });
    await settleAsync();
    await settleAsync();
    assert.equal(view.containers.get('session-1').childCount, 119);
    assert.equal(view.getMeta().rootItemCount, 119);
    assert.ok(view.lastTotalHeight < initialHeight, 'mixed-root total height reconciled without full scan');
});

test('minor: metadata-only upsert preserves liveTabIds on least-loaded rows', async () => {
    const { view } = await loadView({ sessionCount: 8 });
    const base = view.getLoadedNode('tab-0');
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        upserts: [{ ...base, title: 'Live tab', liveTabIds: [9001], revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    const { liveTabIds: ignoredLive, ...metadataOnlyBase } = base;
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        upserts: [{ ...metadataOnlyBase, title: 'Renamed live', revision: 3 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.deepEqual(view.getLoadedNode('tab-0').liveTabIds, [9001]);
    assert.equal(view.getLoadedNode('tab-0').title, 'Renamed live');
});

// Live Only group visibility regressions: group headers are structural navigation rows, not just
// children of an already-hydrated child page. These tests pin the previously lost cases from the
// bounded virtual rewrite: collapsing a live group, rendering an unhydrated pre-existing group,
// and rendering a newly created background group before its child container is hydrated.
test('Live Only keeps a collapsed live group header visible and restores its children on expand', async () => {
    const { view, renderer } = await loadView({
        groupDefs: [{
            kind: 'group', logicalId: 'live-group', name: 'Live Group', color: 'blue', children: [
                { logicalId: 'live-c0', title: 'Live child 0', liveTabIds: [7001] },
                { logicalId: 'live-c1', title: 'Live child 1', liveTabIds: [7002] }
            ]
        }],
        sessionCount: 0
    });
    view.setLiveOnly(true);
    assert.ok(renderer.rows.has('live-group'), 'expanded live group header is rendered');
    assert.ok(renderer.rows.has('live-c0'), 'expanded live child is rendered');

    view.setGroupCollapsed('live-group', true);
    assert.equal(renderer.rows.has('live-group'), true, 'collapsing must not erase the group header');
    assert.equal(renderer.rows.get('live-group').collapsed, true);
    assert.equal(renderer.rows.has('live-c0'), false, 'collapsed children remain hidden');
    assert.equal(renderer.rows.has('live-c1'), false);

    view.setGroupCollapsed('live-group', false);
    assert.equal(renderer.rows.has('live-c0'), true, 'expanding restores live child rows');
    assert.equal(renderer.rows.has('live-c1'), true);
});

test('Live Only renders unhydrated group headers instead of dropping groups beyond the hydration budget', async () => {
    const groupDefs = Array.from({ length: 6 }, (_, index) => ({
        kind: 'group',
        logicalId: `live-g${index}`,
        name: `Live Group ${index}`,
        color: index % 2 ? 'red' : 'blue',
        children: [
            { logicalId: `live-g${index}-c0`, title: `Group ${index} child 0`, liveTabIds: [8000 + index * 2] },
            { logicalId: `live-g${index}-c1`, title: `Group ${index} child 1`, liveTabIds: [8001 + index * 2] }
        ]
    }));
    const { view, renderer } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 500 });
    // Initial normal-mode load hydrates at most MAX_GROUP_HYDRATION_FETCHES (4) child containers.
    const hydratedBeforeToggle = [...view.containers.keys()].filter(id => id.startsWith('live-g')).length;
    assert.ok(hydratedBeforeToggle <= 4, `expected bounded hydration, got ${hydratedBeforeToggle}`);
    view.setLiveOnly(true);
    for (let index = 0; index < groupDefs.length; index += 1) {
        assert.ok(renderer.rows.has(`live-g${index}`), `Live Only must still show group header live-g${index}`);
    }
});

test('Live Only renders a newly upserted background group header before child hydration', async () => {
    const liveRoot = [
        { kind: 'tab', logicalId: 'root-live-0', title: 'Live root 0', liveTabIds: [9101] },
        { kind: 'tab', logicalId: 'root-live-1', title: 'Live root 1', liveTabIds: [9102] }
    ];
    const { view, renderer } = await loadView({ groupDefs: liveRoot, sessionCount: 0 });
    view.setLiveOnly(true);
    const newGroup = {
        logicalId: 'background-group',
        sessionId: 'session-1',
        kind: 'group',
        containerId: 'session-1',
        label: 10 * LABEL_GAP,
        revision: 1,
        name: 'Background Group',
        color: 'green',
        childCount: 2,
        logicalTabCount: 2
    };
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        upserts: [newGroup], moved: [], deleted: [], liveChanges: [],
        activeLogicalId: null, sessionMeta: null
    });
    assert.ok(renderer.rows.has('background-group'), 'newly created background group header must render immediately');
    assert.equal(renderer.rows.get('background-group').collapsed, false);
    assert.equal(renderer.rows.get('background-group').node.kind, 'group');
});

test('Live Only still hides a fully hydrated group that contains only unmounted logical tabs', async () => {
    const { view, renderer } = await loadView({
        groupDefs: [{
            kind: 'group', logicalId: 'saved-only', name: 'Saved Only', color: 'grey', children: [
                { logicalId: 'saved-c0', title: 'Saved child 0' },
                { logicalId: 'saved-c1', title: 'Saved child 1' }
            ]
        }],
        sessionCount: 0
    });
    view.setLiveOnly(true);
    assert.equal(renderer.rows.has('saved-only'), false, 'group with no mounted descendants stays hidden in Live Only');
    assert.equal(renderer.rows.has('saved-c0'), false);
});

// --- Sidebar refresh contract: batch projection, derived Live Only group visibility and O(1) delta path ---
test('Live Only batch delete hides a hydrated group once no mounted descendants remain and preserves DOM identities', async () => {
    const groupDefs = [
        { kind: 'tab', logicalId: 'root-a', title: 'Root A', liveTabIds: [9901] },
        { kind: 'tab', logicalId: 'root-b', title: 'Root B', liveTabIds: [9902] },
        { kind: 'group', logicalId: 'mixed-g', name: 'Mixed', color: 'blue', children: [
            { logicalId: 'mixed-live', title: 'Mixed Live', liveTabIds: [9101] },
            { logicalId: 'mixed-saved', title: 'Mixed Saved' }
        ] },
        { kind: 'group', logicalId: 'live-g', name: 'Live Group', color: 'red', children: [
            { logicalId: 'live-c0', title: 'Live 0', liveTabIds: [9201] },
            { logicalId: 'live-c1', title: 'Live 1', liveTabIds: [9202] }
        ] }
    ];
    const { view, renderer, session } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 500 });
    view.setLiveOnly(true);
    assert.ok(renderer.rows.has('mixed-g'));
    assert.ok(renderer.rows.has('mixed-live'));
    assert.equal(renderer.rows.has('mixed-saved'), false);
    const tokensBefore = new Map([...renderer.rows.entries()].map(([id, row]) => [id, row.identityToken]));
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;

    // Deleting the only mounted child leaves a saved-only sibling: the group still exists, but Live Only must hide its header.
    const mixed = session.nodeById.get('mixed-g');
    const mixedSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed', corrective: true,
        upserts: [{ ...mixed, childCount: 1, logicalTabCount: 1 }],
        moved: [], deleted: [{ logicalId: 'mixed-live', revision: 2 }],
        liveChanges: [], activeLogicalId: null,
        sessionMeta: { name: 'Fake Session', lastActiveLogicalId: 'root-a', logicalTabCount: 1, rootItemCount: 4 }
    });
    assert.equal(mixedSummary.fullRenders, 0, 'derived Live Only hide reconciles once without a full re-render');
    assert.equal(renderer.rows.has('mixed-g'), false, 'group header hides immediately when complete loaded container proves zero mounted descendants');
    assert.equal(renderer.rows.has('mixed-live'), false);
    assert.equal(renderer.rows.has('mixed-saved'), false);
    assert.equal(renderer.rows.get('root-a').identityToken, tokensBefore.get('root-a'), 'unaffected row identity preserved');
    assert.equal(renderer.fullRenders, fullRendersBefore);

    // Delete one of two mounted children: header and surviving child stay visible.
    const liveGroup = session.nodeById.get('live-g');
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed', corrective: true,
        upserts: [{ ...liveGroup, childCount: 1, logicalTabCount: 1 }],
        moved: [], deleted: [{ logicalId: 'live-c0', revision: 2 }],
        liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.ok(renderer.rows.has('live-g'));
    assert.ok(renderer.rows.has('live-c1'));
    assert.equal(renderer.rows.has('live-c0'), false);
    // Collapsing then deleting the last mounted child and the auto-deleted group removes the collapsed header immediately.
    view.setGroupCollapsed('live-g', true);
    assert.equal(renderer.rows.has('live-g'), true);
    const fullRendersBeforeCollapseDelete = renderer.fullRenders;
    const collapseDeleteSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed', corrective: true,
        upserts: [], moved: [],
        deleted: [{ logicalId: 'live-c1', revision: 2 }, { logicalId: 'live-g', revision: 2 }],
        liveChanges: [], activeLogicalId: null,
        sessionMeta: { name: 'Fake Session', lastActiveLogicalId: 'root-a', logicalTabCount: 0, rootItemCount: 3 }
    });
    assert.equal(collapseDeleteSummary.fullRenders, 0);
    assert.equal(renderer.rows.has('live-g'), false, 'collapsed group header disappears when the group is deleted');
    assert.equal(renderer.rows.has('live-c1'), false);
    assert.equal(renderer.rows.get('root-a').identityToken, tokensBefore.get('root-a'));
    assert.equal(renderer.fullRenders, fullRendersBeforeCollapseDelete, 'batch reconciliation preserved renderer identity pass');
});

test('Live Only hides an authoritative zero-child group immediately even when collapsed or unhydrated', async () => {
    const groupDefs = Array.from({ length: 6 }, (_, index) => ({
        kind: 'group',
        logicalId: `zero-g${index}`,
        name: `Zero Group ${index}`,
        color: index % 2 ? 'red' : 'blue',
        children: [
            { logicalId: `zero-g${index}-c0`, title: `Child ${index}-0`, liveTabIds: [9300 + index * 2] },
            { logicalId: `zero-g${index}-c1`, title: `Child ${index}-1`, liveTabIds: [9301 + index * 2] }
        ]
    }));
    const { view, renderer, session } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 500 });
    const transport = session.transport;
    view.setLiveOnly(true);
    const loadedGroupId = 'zero-g0';
    const unhydrated = groupDefs.map(def => def.logicalId).find(id => !view.containers.has(id));
    assert.ok(unhydrated, 'one pre-existing group remains beyond the bounded hydration budget');
    assert.ok(renderer.rows.has(unhydrated));
    assert.ok(renderer.rows.has(loadedGroupId));
    const pageCallsBefore = transport.pageCalls.length;

    // Non-zero declared children keep the collapsed/unhydrated optimistic header visible after a counter decrement.
    const unhydratedNode = session.nodeById.get(unhydrated);
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed',
        upserts: [{ ...unhydratedNode, childCount: 1, logicalTabCount: 1 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(renderer.rows.has(unhydrated), true, 'unhydrated group with nonzero declared children stays visible until a complete container proves otherwise');
    assert.equal(transport.pageCalls.length, pageCallsBefore, 'counter upsert does not trigger hydration reads');

    // Authoritative zero-child upsert hides the unhydrated header immediately.
    const zeroSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed',
        upserts: [{ ...unhydratedNode, childCount: 0, logicalTabCount: 0 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(zeroSummary.fullRenders, 0);
    assert.equal(renderer.rows.has(unhydrated), false, 'authoritative zero-child unhydrated group hides immediately in Live Only');
    assert.equal(transport.pageCalls.length, pageCallsBefore);

    // Collapsed loaded group with zero declared children also hides immediately.
    const loadedNode = session.nodeById.get(loadedGroupId);
    view.setGroupCollapsed(loadedGroupId, true);
    assert.equal(renderer.rows.has(loadedGroupId), true);
    view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed',
        upserts: [{ ...loadedNode, childCount: 0, logicalTabCount: 0 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(renderer.rows.has(loadedGroupId), false, 'authoritative zero-child collapsed group hides immediately in Live Only');
});

test('normal-mode batch auto-delete removes the emptied group and children in one pass without resetting sibling identities', async () => {
    const groupDefs = [
        { kind: 'tab', logicalId: 'n-root-a', title: 'N Root A' },
        { kind: 'tab', logicalId: 'n-root-b', title: 'N Root B' },
        { kind: 'group', logicalId: 'n-group', name: 'N Group', color: 'blue', children: [
            { logicalId: 'n-child', title: 'N Child' }
        ] }
    ];
    const { view, renderer } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 200 });
    const tokensBefore = new Map([...renderer.rows.entries()].map(([id, row]) => [id, row.identityToken]));
    assert.ok(renderer.rows.has('n-group'));
    assert.ok(renderer.rows.has('n-child'));
    renderer.resetCounters();
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed', corrective: true,
        upserts: [],
        moved: [],
        deleted: [{ logicalId: 'n-child', revision: 2 }, { logicalId: 'n-group', revision: 2 }],
        liveChanges: [], activeLogicalId: null,
        sessionMeta: { name: 'Fake Session', lastActiveLogicalId: 'n-root-a', logicalTabCount: 2, rootItemCount: 2 }
    });
    assert.equal(summary.fullRenders, 0, 'targeted removal handles the complete auto-delete batch');
    assert.equal(renderer.fullRenders, fullRendersBefore);
    assert.deepEqual([...renderer.rows.keys()], ['n-root-a', 'n-root-b']);
    assert.equal(renderer.rows.get('n-root-a').identityToken, tokensBefore.get('n-root-a'));
    assert.equal(renderer.rows.get('n-root-b').identityToken, tokensBefore.get('n-root-b'));
    assert.equal(view.rowsByLogicalId.has('n-group'), false);
    assert.equal(view.rowsByLogicalId.has('n-child'), false);
    assert.equal(view.containers.has('n-group'), false);
});

// --- Stage 2: sync token, load-race buffering, bounded reconcile, invalidation, and visibility rules ---
function createSyncSession({ count = 30, sessionId = 'session-1', groupDefs = null, epoch = 'epoch-1', seq = 5 } = {}) {
    const sim = makeSimpleSession({ count, sessionId, groupDefs });
    const sync = { epoch, seq };
    const baseHandler = sim.transport.handler;
    sim.transport.handler = async message => {
        if (message.type === 'GET_SESSION_SYNC') {
            return { sessionId: sim.meta.sessionId, workerEpoch: sync.epoch, sessionSeq: sync.seq };
        }
        if (message.type === 'GET_SESSION_META') {
            return { ...(await baseHandler(message)), workerEpoch: sync.epoch, sessionSeq: sync.seq };
        }
        return baseHandler(message);
    };
    return { ...sim, sync, baseHandler };
}

async function loadSyncView({
    session,
    isVisible = () => true,
    maxCachedItems = 500,
    pageSize = 100,
    onMetaUpdated = null,
    onError = null
} = {}) {
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage,
        windowId: 11,
        renderer,
        pageSize,
        maxCachedItems,
        overscan: 20,
        rowHeight: 32,
        timers,
        isVisible,
        onMetaUpdated,
        onError
    });
    await view.loadInitial();
    return { view, renderer, timers };
}

test('loadInitial buffers deltas while in flight and replays only deltas newer than the loaded token baseline', async () => {
    const sim = createSyncSession({ count: 5, epoch: 'epoch-1', seq: 5 });
    const baseHandler = sim.transport.handler;
    let releasePage;
    let signalEntered;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    let firstPage = true;
    sim.transport.handler = async message => {
        if (message.type === 'GET_CONTAINER_PAGE' && firstPage) {
            firstPage = false;
            const pageSnapshot = await baseHandler(message);
            signalEntered();
            await new Promise(resolve => { releasePage = resolve; });
            return pageSnapshot;
        }
        return baseHandler(message);
    };
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: sim.transport.sendMessage,
        windowId: 11,
        renderer,
        pageSize: 100,
        maxCachedItems: 500,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    const loading = view.loadInitial();
    await entered;
    const newTab = {
        logicalId: 'buffered-tab',
        sessionId: 'session-1',
        kind: 'tab',
        containerId: 'session-1',
        label: 6 * LABEL_GAP,
        revision: 1,
        url: 'https://example.test/buffered',
        title: 'Buffered',
        liveTabIds: []
    };
    sim.rootItems.push(newTab);
    sim.nodeById.set(newTab.logicalId, newTab);
    const staleSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [{ ...sim.nodeById.get('tab-0'), title: 'Stale During Load', revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-1', sessionSeq: 5
    });
    assert.equal(staleSummary.buffered, true, 'delta during load is buffered instead of dropped');
    const newSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [newTab], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-1', sessionSeq: 6
    });
    assert.equal(newSummary.buffered, true);
    assert.equal(view.getLoadedNode('buffered-tab'), null, 'buffered delta is not applied before initial load finishes');
    releasePage();
    await loading;
    await settleAsync();
    assert.ok(view.getLoadedNode('buffered-tab'), 'buffered delta newer than baseline is replayed after load');
    assert.equal(view.getLoadedNode('tab-0').title, 'Tab 0', 'buffered delta at or before baseline is not replayed');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-1', sessionSeq: 6 });
});

test('checkSync token match returns O(1) without reconcile, page reads or DOM work', async () => {
    const sim = createSyncSession({ count: 10, epoch: 'epoch-1', seq: 5 });
    const { view, renderer } = await loadSyncView({ session: sim });
    const messagesBefore = sim.transport.messages.length;
    const pageCallsBefore = sim.transport.pageCalls.length;
    const fullRendersBefore = renderer.fullRenders;
    const result = await view.checkSync({ reason: 'focus' });
    assert.equal(result.checked, true);
    assert.equal(result.matched, true);
    assert.equal(result.reconciled, false);
    assert.deepEqual(sim.transport.messages.slice(messagesBefore).map(message => message.type), ['GET_SESSION_SYNC']);
    assert.equal(sim.transport.pageCalls.slice(pageCallsBefore).length, 0, 'token match issues no container reads');
    assert.equal(renderer.fullRenders, fullRendersBefore);
});

test('sync token mismatch performs one anchor-centred bounded reconcile preserving scroll and selection', async () => {
    const big = makeBigSessionTransport({ total: 5000 });
    const sync = { epoch: 'epoch-big', seq: 10 };
    const base = big.transport.handler;
    big.transport.handler = async message => {
        if (message.type === 'GET_SESSION_SYNC') return { sessionId: 'big-s1', workerEpoch: sync.epoch, sessionSeq: sync.seq };
        if (message.type === 'GET_SESSION_META') return { ...(await base(message)), workerEpoch: sync.epoch, sessionSeq: sync.seq };
        return base(message);
    };
    const renderer = new FakeRenderer({ scrollTop: 0, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: big.transport.sendMessage, windowId: 7, renderer,
        pageSize: 100, maxCachedItems: 500, overscan: 20, rowHeight: 32, timers
    });
    await view.loadInitial();
    await view.handleViewportScroll({ scrollTop: 2500 * 32, height: 640 });
    await settleAsync();
    await settleAsync();
    const renderedRows = view.getRenderedRows();
    assert.ok(renderedRows.length > 0);
    const selectedId = renderedRows[0].logicalId;
    view.setSelectedLogicalIds(new Set([selectedId]));
    const scrollBefore = view._viewportOverride?.scrollTop;
    assert.equal(scrollBefore, 2500 * 32);
    simMetaRename: {
        big.meta.name = 'Big Renamed';
        big.meta.rootItemCount = 5000;
        big.meta.logicalTabCount = 5000;
        sync.seq = 12;
    }
    const messagesBefore = big.transport.messages.length;
    const pageCallsBefore = big.transport.pageCalls.length;
    const result = await view.checkSync({ reason: 'focus' });
    assert.equal(result.checked, true);
    assert.equal(result.matched, false);
    assert.equal(result.reconciled, true);
    const newMessages = big.transport.messages.slice(messagesBefore);
    assert.deepEqual(newMessages.map(message => message.type), ['GET_SESSION_SYNC', 'GET_SESSION_META', 'GET_CONTAINER_PAGE']);
    const reconcilePages = big.transport.pageCalls.slice(pageCallsBefore);
    assert.equal(reconcilePages.length, 1, 'flat root reconcile requests one anchor-centred root page');
    assert.ok(Number.isSafeInteger(reconcilePages[0].anchorLogicalId) || typeof reconcilePages[0].anchorLogicalId === 'string');
    assert.equal(reconcilePages[0].containerId, 'big-s1');
    assert.ok(reconcilePages[0].limit <= 200);
    assert.equal(newMessages.some(message => message.type === 'GET_LOGICAL_ITEMS' || message.type === 'GET_CURRENT_SESSION_STATE'), false);
    assert.equal(view.getMeta().name, 'Big Renamed');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-big', sessionSeq: 12 });
    assert.equal(view.selectedLogicalIds.has(selectedId), true, 'selection survives reconcile');
    assert.equal(view._viewportOverride?.scrollTop, scrollBefore, 'scroll position survives reconcile');
    assert.ok(renderer.rows.size <= Math.ceil(640 / 32) + 1 + 2 * 20, 'DOM rows stay bounded by visible slice plus overscan');
});

test('bounded reconcile refreshes visible groups within the hydration fetch cap and preserves collapse state', async () => {
    const groupDefs = Array.from({ length: 6 }, (_, groupIndex) => ({
        kind: 'group',
        logicalId: `rg-${groupIndex}`,
        name: `Reconcile Group ${groupIndex}`,
        color: 'blue',
        children: [
            { logicalId: `rg-${groupIndex}-c0`, title: `RG ${groupIndex} Child 0` },
            { logicalId: `rg-${groupIndex}-c1`, title: `RG ${groupIndex} Child 1` }
        ]
    }));
    const sim = createSyncSession({ groupDefs, sessionCount: 0, epoch: 'epoch-groups', seq: 3 });
    const { view, renderer } = await loadSyncView({ session: sim, maxCachedItems: 500 });
    view.setGroupCollapsed('rg-0', true);
    view.setSelectedLogicalIds(new Set(['rg-1-c0']));
    sim.meta.name = 'Reconciled Groups';
    sim.meta.rootItemCount = 6;
    sim.meta.logicalTabCount = 12;
    sim.sync.seq = 7;
    sim.transport.messages.length = 0;
    sim.transport.pageCalls.length = 0;
    const fullRendersBefore = renderer.fullRenders;
    const result = await view.checkSync({ reason: 'visibility' });
    assert.equal(result.reconciled, true);
    const types = sim.transport.messages.map(message => message.type);
    assert.equal(types.includes('GET_CURRENT_SESSION_STATE'), false);
    assert.equal(types.includes('GET_LOGICAL_ITEMS'), false);
    const pageCalls = sim.transport.pageCalls;
    const rootPages = pageCalls.filter(call => call.containerId === 'session-1');
    const groupPages = pageCalls.filter(call => call.containerId !== 'session-1');
    assert.equal(rootPages.length, 1, 'one anchor-centred root page is requested');
    assert.ok(rootPages[0].anchorLogicalId, 'root page is anchor-centred');
    assert.ok(groupPages.length <= 4, `visible group hydration is bounded to 4 pages, got ${groupPages.length}`);
    assert.ok(pageCalls.every(call => call.limit <= 200));
    assert.equal(view.getMeta().name, 'Reconciled Groups');
    assert.equal(view.isGroupCollapsed('rg-0'), true, 'collapse state survives reconcile');
    assert.equal(view.selectedLogicalIds.has('rg-1-c0'), true, 'selection survives reconcile');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-groups', sessionSeq: 7 });
    assert.ok(renderer.rows.size <= 100);
    assert.ok(renderer.fullRenders - fullRendersBefore <= 1, 'reconcile renders visible slice at most once');
});

test('hidden sidebar performs zero sync/reconcile work and reconciles lazily when visible again', async () => {
    let visible = false;
    const sim = createSyncSession({ count: 30, epoch: 'epoch-h', seq: 4 });
    const { view, renderer, timers } = await loadSyncView({ session: sim, isVisible: () => visible });
    sim.transport.messages.length = 0;
    const fullRendersBefore = renderer.fullRenders;
    const skipped = await view.checkSync();
    assert.equal(skipped.checked, false);
    assert.equal(skipped.skippedHidden, true);
    assert.equal(sim.transport.messages.length, 0);
    const hiddenReconcile = await view.reconcileVisibleView();
    assert.equal(hiddenReconcile.reconciled, false);
    assert.equal(hiddenReconcile.hidden, true);
    assert.equal(sim.transport.messages.length, 0);
    sim.meta.name = 'Changed While Hidden';
    sim.sync.seq = 8;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        invalidation: true, workerEpoch: 'epoch-h', sessionSeq: 8,
        upserts: [], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(summary.reconcileNeeded, true);
    assert.equal(sim.transport.messages.length, 0, 'hidden invalidation performs zero transport work');
    assert.equal(renderer.fullRenders, fullRendersBefore, 'hidden invalidation performs zero DOM work');
    await timers.advance(0);
    await settleAsync();
    assert.equal(sim.transport.messages.length, 0, 'hidden timer does not reconcile');
    visible = true;
    const result = await view.checkSync({ reason: 'visibility' });
    assert.equal(result.reconciled, true);
    const types = sim.transport.messages.map(message => message.type);
    assert.ok(types.includes('GET_SESSION_META'));
    assert.ok(types.includes('GET_CONTAINER_PAGE'));
    assert.equal(types.includes('GET_CURRENT_SESSION_STATE'), false);
    assert.equal(types.includes('GET_LOGICAL_ITEMS'), false);
    assert.equal(view.getMeta().name, 'Changed While Hidden');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-h', sessionSeq: 8 });
});

test('visible bulk invalidation coalesces into one bounded reconcile without row arrays', async () => {
    const sim = createSyncSession({ count: 30, epoch: 'epoch-v', seq: 4 });
    const { view, renderer, timers } = await loadSyncView({ session: sim });
    // Server truth changed: tab-0 was removed by a large bulk action and token advanced.
    sim.rootItems.splice(0, 1);
    sim.nodeById.delete('tab-0');
    sim.meta.logicalTabCount = 29;
    sim.meta.rootItemCount = 29;
    sim.sync.seq = 9;
    sim.transport.messages.length = 0;
    sim.transport.pageCalls.length = 0;
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        invalidation: true, workerEpoch: 'epoch-v', sessionSeq: 9,
        upserts: [], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(summary.reconcileNeeded, true);
    assert.equal(summary.patchedRows, 0);
    await timers.advance(0);
    await settleAsync();
    await settleAsync();
    const types = sim.transport.messages.map(message => message.type);
    assert.deepEqual(types, ['GET_SESSION_META', 'GET_CONTAINER_PAGE'], 'visible invalidation reconciles with metadata + one bounded root page');
    assert.ok(sim.transport.pageCalls.every(call => call.containerId === 'session-1' && call.limit <= 200));
    assert.equal(view.getLoadedNode('tab-0'), null, 'reconciled page drops the bulk-deleted row');
    assert.equal(view.getMeta().logicalTabCount, 29);
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-v', sessionSeq: 9 });
    assert.ok(renderer.fullRenders - fullRendersBefore <= 1);
    assert.ok(renderer.rows.size <= Math.ceil(640 / 32) + 1 + 2 * 20);
});

test('sync token gap or epoch change marks the view stale and reconciles through a bounded read', async () => {
    const sim = createSyncSession({ count: 20, epoch: 'epoch-gap', seq: 5 });
    const { view, timers } = await loadSyncView({ session: sim });
    const tab = sim.nodeById.get('tab-1');
    sim.transport.messages.length = 0;
    sim.transport.pageCalls.length = 0;
    const gapSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [{ ...tab, title: 'Gap applied optimistically', revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-gap', sessionSeq: 7
    });
    assert.equal(gapSummary.syncGap, true);
    sim.meta.name = 'Gap Reconciled';
    sim.sync.seq = 7;
    await timers.advance(0);
    await settleAsync();
    await settleAsync();
    const gapTypes = sim.transport.messages.map(message => message.type);
    assert.equal(gapTypes.includes('GET_SESSION_META'), true);
    assert.equal(gapTypes.includes('GET_CONTAINER_PAGE'), true);
    assert.equal(gapTypes.includes('GET_CURRENT_SESSION_STATE'), false);
    assert.equal(view.getMeta().name, 'Gap Reconciled');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-gap', sessionSeq: 7 });
    // Duplicate/old sequence is ignored (no patch/apply) once the token is current.
    const duplicate = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [{ ...tab, title: 'Duplicate Old', revision: 3 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-gap', sessionSeq: 7
    });
    assert.equal(duplicate.duplicate, true);
    assert.notEqual(view.getLoadedNode('tab-1')?.title, 'Duplicate Old');

    // Epoch change (worker restart) is detected as stale even when the numeric sequence is lower.
    sim.transport.messages.length = 0;
    sim.sync.epoch = 'epoch-restarted';
    sim.sync.seq = 1;
    sim.meta.name = 'After Worker Restart';
    const epochSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-restarted', sessionSeq: 1
    });
    assert.equal(epochSummary.syncGap, true);
    await timers.advance(0);
    await settleAsync();
    await settleAsync();
    assert.equal(view.getMeta().name, 'After Worker Restart');
    assert.deepEqual(view.getSyncToken(), { workerEpoch: 'epoch-restarted', sessionSeq: 1 });
});

test('sessionDeleted delta clears the bound session view immediately', async () => {
    const sim = createSyncSession({ count: 3, epoch: 'epoch-del', seq: 2 });
    const { view, renderer } = await loadSyncView({ session: sim });
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        sessionDeleted: true, upserts: [], moved: [], deleted: [], liveChanges: [],
        activeLogicalId: null, sessionMeta: null, workerEpoch: 'epoch-del', sessionSeq: 3
    });
    assert.equal(summary.sessionDeleted, true);
    assert.equal(view.getSessionId(), null);
    assert.equal(view.getCachedRowCount(), 0);
    assert.equal(renderer.rows.size, 0);
});

test('single-tab sidebar delta path performs no full container-map iteration, no requests and no cache scan', async () => {
    class CountingMap extends Map {
        constructor(entries) {
            super(entries);
            this.iterationCount = 0;
            this.getCount = 0;
        }
        reset() { this.iterationCount = 0; this.getCount = 0; }
        get(key) { this.getCount += 1; return super.get(key); }
        values() { this.iterationCount += 1; return super.values(); }
        keys() { this.iterationCount += 1; return super.keys(); }
        entries() { this.iterationCount += 1; return super.entries(); }
        forEach(callback, thisArg) { this.iterationCount += 1; return super.forEach(callback, thisArg); }
        [Symbol.iterator]() { this.iterationCount += 1; return super[Symbol.iterator](); }
    }
    const groupDefs = Array.from({ length: 30 }, (_, index) => ({
        kind: 'group',
        logicalId: `perf-g${index}`,
        name: `Perf Group ${index}`,
        color: 'blue',
        children: [
            { logicalId: `perf-g${index}-c0`, title: `Perf Child ${index}-0`, liveTabIds: [9500 + index] },
            { logicalId: `perf-g${index}-c1`, title: `Perf Child ${index}-1`, liveTabIds: [9600 + index] }
        ]
    }));
    const { view, renderer, session } = await loadView({ groupDefs, sessionCount: 0, maxCachedItems: 200, pageSize: 100 });
    const transport = session.transport;
    const loadedChildId = [...view.rowsByLogicalId.keys()].find(id => /-c\d$/.test(id) && renderer.rows.has(id));
    assert.ok(loadedChildId, 'a hydrated child row is rendered for the ordinary delta check');
    view.containers = new CountingMap(view.containers);
    const requestsBefore = transport.messages.length;
    const fullRendersBefore = renderer.fullRenders;
    const domBefore = view.getDomRowCount();

    view.containers.reset();
    const loaded = view.getLoadedNode(loadedChildId);
    const metadataSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed',
        upserts: [{ ...loaded, title: 'Renamed in place', revision: loaded.revision + 1 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(metadataSummary.patchedRows, 1);
    assert.equal(view.containers.iterationCount, 0, 'metadata delta must not iterate the loaded-container cache');
    assert.equal(transport.messages.length, requestsBefore, 'metadata delta emits zero transport requests');

    view.containers.reset();
    const deleteSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1',
        durabilityState: 'committed', corrective: true,
        upserts: [], moved: [], deleted: [{ logicalId: loadedChildId, revision: loaded.revision + 2 }],
        liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(deleteSummary.deletedRows, 1);
    assert.equal(view.containers.iterationCount, 0, 'single-tab delete must not iterate the loaded-container cache or trim scan');
    assert.equal(transport.messages.length, requestsBefore, 'single-tab delete emits zero transport requests');
    assert.equal(renderer.fullRenders, fullRendersBefore, 'ordinary row delete does not full-render');
    assert.ok(view.getCachedRowCount() <= 200);
    assert.ok(view.getDomRowCount() <= Math.max(domBefore, 61));
    assert.equal(view.rowsByLogicalId.has(loadedChildId), false);
    assert.equal(session.nodeById.has(loadedChildId), true);
});

test('combined invalidation and sessionDeleted clears a visible bound view immediately', async () => {
    const sim = createSyncSession({ count: 3, epoch: 'epoch-combo', seq: 2 });
    const { view, renderer, timers } = await loadSyncView({ session: sim });
    sim.transport.messages.length = 0;
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        invalidation: true, sessionDeleted: true, workerEpoch: 'epoch-combo', sessionSeq: 3,
        upserts: [], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(summary.sessionDeleted, true);
    assert.equal(view.getSessionId(), null);
    assert.equal(view.getCachedRowCount(), 0);
    assert.equal(renderer.rows.size, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore + 1);
    await timers.advance(0);
    assert.equal(sim.transport.messages.length, 0, 'clearing via sessionDeleted schedules no reconcile request');
});

test('hidden combined invalidation and sessionDeleted stays lazy with zero transport or DOM work', async () => {
    let visible = false;
    const sim = createSyncSession({ count: 3, epoch: 'epoch-combo-hidden', seq: 2 });
    const { view, renderer, timers } = await loadSyncView({ session: sim, isVisible: () => visible });
    sim.transport.messages.length = 0;
    const fullRendersBefore = renderer.fullRenders;
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        invalidation: true, sessionDeleted: true, workerEpoch: 'epoch-combo-hidden', sessionSeq: 3,
        upserts: [], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(summary.sessionDeleted, true);
    assert.equal(view.getSessionId(), 'session-1', 'hidden view waits for visibility instead of clearing eagerly');
    assert.equal(sim.transport.messages.length, 0);
    assert.equal(renderer.fullRenders, fullRendersBefore);
    await timers.advance(0);
    assert.equal(sim.transport.messages.length, 0);
});

test('reconcile GET_SESSION_META rejection preserves the loaded view, buffers deltas and retries with bounded backoff', async () => {
    const sim = createSyncSession({ count: 5, epoch: 'epoch-meta-err', seq: 5 });
    const metaCallbacks = [];
    const errors = [];
    const { view, renderer, timers } = await loadSyncView({
        session: sim,
        onMetaUpdated: meta => metaCallbacks.push(meta),
        onError: error => errors.push(error)
    });
    const baseHandler = sim.transport.handler;
    let metaCalls = 0;
    let signalEntered;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    const gate = deferred();
    sim.transport.handler = async message => {
        if (message.type === 'GET_SESSION_META') {
            metaCalls += 1;
            if (metaCalls === 1) {
                signalEntered();
                return gate.promise;
            }
        }
        return baseHandler(message);
    };
    const metaBefore = view.getMeta();
    const rowBefore = view.getLoadedNode('tab-0');
    const cachedBefore = view.getCachedRowCount();
    const reconcile = view.reconcileVisibleView({ reason: 'meta-rejection' });
    await entered;
    const bufferedSummary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [{ ...rowBefore, title: 'Buffered after meta error', revision: 2 }],
        moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null,
        workerEpoch: 'epoch-meta-err', sessionSeq: 7
    });
    assert.equal(bufferedSummary.buffered, true);
    gate.reject(new Error('metadata dispatch rejected'));
    const failed = await reconcile;
    assert.equal(failed.reconciled, false);
    assert.match(String(failed.error), /metadata dispatch rejected/);
    assert.equal(view.getSessionId(), 'session-1');
    assert.deepEqual(view.getMeta(), metaBefore);
    assert.equal(view.getLoadedNode('tab-0').title, rowBefore.title);
    assert.equal(view.getCachedRowCount(), cachedBefore);
    assert.ok(renderer.rows.size > 0, 'existing rendered rows remain present');
    assert.equal(view.pendingSyncDeltas.length, 1, 'delta received during failed reconcile remains buffered');
    assert.equal(view.syncStale, true);
    assert.equal(view.pendingReconcile, true);
    assert.equal(metaCallbacks.length, 0, 'dispatch failure does not notify the host that the session cleared');
    assert.ok(errors.some(error => /metadata dispatch rejected/.test(String(error?.message ?? error))));
    assert.ok(timers.timers.size >= 1, 'a bounded retry timer is scheduled');
    sim.meta.name = 'Recovered After Meta Error';
    sim.sync.seq = 6;
    const nextDue = Math.min(...[...timers.timers.values()].map(timer => timer.due));
    await timers.advance(nextDue);
    await settleAsync();
    await settleAsync();
    assert.equal(view.getMeta().name, 'Recovered After Meta Error');
    assert.equal(view.getLoadedNode('tab-0').title, 'Buffered after meta error', 'buffered newer delta replays after retry');
    assert.equal(view.getSyncToken().sessionSeq, 7);
    assert.equal(view.pendingSyncDeltas.length, 0);
    assert.equal(metaCallbacks.at(-1)?.name, 'Recovered After Meta Error');
});

test('null sync token checkSync reconciles through confirmed metadata and notifies the host clear', async () => {
    const sim = createSyncSession({ count: 4, epoch: 'epoch-unbound', seq: 3 });
    const metaCallbacks = [];
    const { view, renderer } = await loadSyncView({
        session: sim,
        onMetaUpdated: meta => metaCallbacks.push(meta)
    });
    const baseHandler = sim.transport.handler;
    sim.transport.messages.length = 0;
    sim.transport.handler = async message => {
        if (message.type === 'GET_SESSION_SYNC') return null;
        if (message.type === 'GET_SESSION_META') return null;
        return baseHandler(message);
    };
    const result = await view.checkSync({ reason: 'focus' });
    assert.equal(result.checked, true);
    assert.equal(result.matched, false);
    assert.equal(result.reconciled, true);
    assert.equal(result.sessionCleared, true);
    assert.equal(result.tokenAvailable, false);
    assert.equal(view.getSessionId(), null);
    assert.equal(view.getCachedRowCount(), 0);
    assert.equal(renderer.rows.size, 0);
    assert.deepEqual(sim.transport.messages.map(message => message.type), ['GET_SESSION_SYNC', 'GET_SESSION_META']);
    assert.equal(metaCallbacks.length, 1);
    assert.equal(metaCallbacks[0], null);
});

test('reconcile session change reloads the target session and notifies host metadata', async () => {
    const sim = createSyncSession({ count: 3, epoch: 'epoch-switch', seq: 5 });
    const metaCallbacks = [];
    const { view } = await loadSyncView({
        session: sim,
        onMetaUpdated: meta => metaCallbacks.push(meta)
    });
    const targetTab = {
        logicalId: 's2-0', sessionId: 'session-2', kind: 'tab', containerId: 'session-2',
        label: LABEL_GAP, revision: 1, url: 'https://target.test/', title: 'Target Tab', liveTabIds: []
    };
    const targetMeta = {
        sessionId: 'session-2', name: 'Target Session', lastActiveLogicalId: 's2-0',
        logicalTabCount: 1, rootItemCount: 1, activeNativeTabId: null,
        workerEpoch: 'epoch-switch', sessionSeq: 8
    };
    sim.transport.messages.length = 0;
    sim.transport.handler = async message => {
        if (message.type === 'GET_SESSION_SYNC') return { sessionId: 'session-2', workerEpoch: 'epoch-switch', sessionSeq: 8 };
        if (message.type === 'GET_SESSION_META') return { ...targetMeta };
        if (message.type === 'GET_CONTAINER_PAGE' && message.containerId === 'session-2') {
            return { containerId: 'session-2', items: [targetTab], hasMoreBefore: false, hasMoreAfter: false, childCount: 1 };
        }
        return {};
    };
    const result = await view.checkSync({ reason: 'focus' });
    assert.equal(result.reconciled, true);
    assert.equal(result.reloaded, true);
    assert.equal(view.getSessionId(), 'session-2');
    assert.equal(view.getMeta().name, 'Target Session');
    assert.equal(view.getLoadedNode('s2-0')?.title, 'Target Tab');
    assert.equal(metaCallbacks.length, 1);
    assert.equal(metaCallbacks[0]?.sessionId, 'session-2');
    assert.equal(metaCallbacks[0]?.name, 'Target Session');
    assert.deepEqual(sim.transport.messages.map(message => message.type), [
        'GET_SESSION_SYNC', 'GET_SESSION_META', 'GET_SESSION_META', 'GET_CONTAINER_PAGE'
    ]);
});

test('touched front trimming in a deep-scrolled group preserves startOffset and rendered anchoring', async () => {
    const children = Array.from({ length: 80 }, (_, index) => ({
        logicalId: `g-c${index}`, title: `Child ${index}`
    }));
    const session = makeSimpleSession({
        groupDefs: [{ kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children }],
        sessionCount: 0
    });
    const renderer = new FakeRenderer({ scrollTop: 70 * 32, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage,
        windowId: 11,
        renderer,
        pageSize: 50,
        maxCachedItems: 51,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    await settleAsync();
    const groupContainer = view.containers.get('g');
    assert.ok(groupContainer, 'deep-scrolled group container exists');
    assert.ok(Number.isSafeInteger(groupContainer.startOffset) && groupContainer.startOffset > 0,
        `deep group startOffset is positive: ${groupContainer.startOffset}`);
    assert.equal(groupContainer.items.length, 50);
    assert.equal(view.getCachedRowCount(), 51);
    const tailId = groupContainer.items.at(-1).logicalId;
    const tailBefore = view.getRenderedRows().find(row => row.logicalId === tailId);
    assert.ok(tailBefore, 'tail child is rendered and protected');
    const startOffsetBefore = groupContainer.startOffset;
    const firstId = groupContainer.items[0].logicalId;
    const inserted = {
        logicalId: 'g-inserted',
        sessionId: 'session-1',
        kind: 'tab',
        containerId: 'g',
        label: groupContainer.items[10].label - 1,
        revision: 1,
        url: 'https://example.test/inserted',
        title: 'Inserted',
        liveTabIds: []
    };
    const summary = view.applyDelta({
        type: 'LOGICAL_NODES_CHANGED', windowId: 11, sessionId: 'session-1', durabilityState: 'committed',
        upserts: [inserted], moved: [], deleted: [], liveChanges: [], activeLogicalId: null, sessionMeta: null
    });
    assert.equal(summary.handled, true);
    assert.ok(view.getCachedRowCount() <= 51);
    assert.equal(groupContainer.startOffset, startOffsetBefore + 1, 'front trim advances the group startOffset');
    assert.equal(groupContainer.items.some(item => item.logicalId === firstId), false, 'front item was trimmed');
    view.refreshRendering();
    const tailAfter = view.getRenderedRows().find(row => row.logicalId === tailId);
    assert.ok(tailAfter);
    assert.equal(tailAfter.absoluteRow, tailBefore.absoluteRow + 1,
        'inserting before the tail advances it by one row without a front-trim shift');
});

test('global trimCaches advances group startOffset, marks pagination flags and preserves anchoring', async () => {
    const children = Array.from({ length: 80 }, (_, index) => ({
        logicalId: `g-c${index}`, title: `Child ${index}`
    }));
    const session = makeSimpleSession({
        groupDefs: [
            { kind: 'group', logicalId: 'g', name: 'G', color: 'blue', children },
            { kind: 'tab', logicalId: 'root-next', title: 'Root Next' }
        ],
        sessionCount: 0
    });
    // Normalize labels so the deep group page c30..c79 estimates startOffset 30 exactly.
    session.nodeById.get('g').label = LABEL_GAP;
    for (let index = 0; index < 80; index += 1) {
        session.nodeById.get(`g-c${index}`).label = (index + 1) * LABEL_GAP;
    }
    session.nodeById.get('root-next').label = 2 * LABEL_GAP;
    const baseHandler = session.transport.handler;
    let initialRootPage = true;
    let initialGroupPage = true;
    session.transport.handler = async message => {
        const page = await baseHandler(message);
        if (message.type === 'GET_CONTAINER_PAGE' && message.containerId === 'session-1'
            && initialRootPage && message.anchorLogicalId === undefined && message.afterLabel === undefined
            && message.beforeLabel === undefined) {
            initialRootPage = false;
            return {
                ...page,
                items: page.items.filter(item => item.logicalId === 'g'),
                hasMoreBefore: false,
                hasMoreAfter: true,
                childCount: 2
            };
        }
        if (message.type === 'GET_CONTAINER_PAGE' && message.containerId === 'g' && initialGroupPage) {
            initialGroupPage = false;
            // Model a deep page whose cached pagination flags start false so the trim must set them.
            return { ...page, hasMoreBefore: false, hasMoreAfter: false };
        }
        return page;
    };
    const renderer = new FakeRenderer({ scrollTop: 70 * 32, height: 640 });
    const timers = new FakeTimers();
    const view = new SidebarSessionView({
        sendMessage: session.transport.sendMessage,
        windowId: 11,
        renderer,
        pageSize: 50,
        maxCachedItems: 51,
        overscan: 20,
        rowHeight: 32,
        timers
    });
    await view.loadInitial();
    await settleAsync();
    const groupContainer = view.containers.get('g');
    assert.ok(groupContainer, 'deep-scrolled group container exists');
    assert.equal(groupContainer.startOffset, 30);
    assert.equal(groupContainer.hasMoreBefore, false);
    assert.equal(groupContainer.items.length, 50);
    assert.equal(groupContainer.items[0].logicalId, 'g-c30');
    assert.equal(view.getCachedRowCount(), 51);
    const tailBefore = view.getRenderedRows().find(row => row.logicalId === 'g-c79');
    assert.ok(tailBefore, 'tail child is rendered and protected');
    assert.equal(tailBefore.absoluteRow, 80);

    const loaded = await view.loadPage('next');
    assert.ok(loaded, 'root next page was appended');
    assert.equal(loaded.items[0].logicalId, 'root-next');
    assert.ok(view.getCachedRowCount() <= 51, 'global trim restored the cache cap');
    assert.equal(groupContainer.startOffset, 31, 'global group front trim advances startOffset by the removed span');
    assert.equal(groupContainer.hasMoreBefore, true, 'global group front trim marks the earlier page as fetchable');
    assert.equal(groupContainer.items.some(item => item.logicalId === 'g-c30'), false, 'front group item was trimmed');
    view.refreshRendering();
    const tailAfter = view.getRenderedRows().find(row => row.logicalId === 'g-c79');
    assert.ok(tailAfter);
    assert.equal(tailAfter.absoluteRow, tailBefore.absoluteRow,
        'global group front trim preserves rendered absolute rows without drift');

    const pageCallsBeforeRefetch = session.transport.pageCalls.length;
    await view.handleViewportScroll({ scrollTop: 0, height: 640 });
    await settleAsync();
    const groupRefetchCalls = session.transport.pageCalls.slice(pageCallsBeforeRefetch)
        .filter(call => call.containerId === 'g');
    assert.ok(groupRefetchCalls.length >= 1, 'hasMoreBefore triggers an earlier group page refetch');
    const refreshedGroup = view.containers.get('g');
    assert.ok(refreshedGroup.items.some(item => item.logicalId === 'g-c30'),
        'earlier group rows refetch after the global front trim');
});

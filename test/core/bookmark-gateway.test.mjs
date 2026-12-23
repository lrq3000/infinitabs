import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';

const gatewayModule = await import('../../src/core/bookmark-gateway.js').catch(() => ({}));
const { BookmarkGateway, BookmarkGatewayError, computeBookmarkMoveIndex } = gatewayModule;

function requireGatewayExports() {
    assert.equal(typeof BookmarkGateway, 'function', 'implement BookmarkGateway');
    assert.equal(typeof BookmarkGatewayError, 'function', 'implement BookmarkGatewayError');
    assert.equal(typeof computeBookmarkMoveIndex, 'function', 'implement computeBookmarkMoveIndex');
}

function createGateway() {
    const simulator = new ChromeBookmarkSimulator();
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    return { simulator, gateway };
}

test('computeBookmarkMoveIndex implements Chromium pre-removal destinations and boundary clamping', () => {
    requireGatewayExports();
    const common = { currentParentId: 'parent', destinationParentId: 'parent' };
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: 0 }), 0, 'same position at start');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: 2 }), 1, 'forward same-parent move');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: 4 }), 3, 'forward append boundary');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 3, requestedIndex: 1 }), 1, 'backward same-parent move');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 3, requestedIndex: 0 }), 0, 'backward to start');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 1, requestedIndex: 1 }), 1, 'same index');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 1, requestedIndex: 2 }), 1, 'pre-removal index immediately after self is a no-op');
    assert.equal(computeBookmarkMoveIndex({ currentParentId: 'a', destinationParentId: 'b', currentIndex: 3, requestedIndex: 1 }), 1, 'cross-parent backward index keeps value');
    assert.equal(computeBookmarkMoveIndex({ currentParentId: 'a', destinationParentId: 'b', currentIndex: 0, requestedIndex: 2 }), 2, 'cross-parent forward index keeps value');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 1, requestedIndex: 9, destinationLength: 4 }), 3, 'clamps forward boundary');
    assert.equal(computeBookmarkMoveIndex({ ...common, currentIndex: 3, requestedIndex: 9, destinationLength: 4 }), 3, 'clamped forward boundary equal to last index is no-op');
    assert.equal(computeBookmarkMoveIndex({ currentParentId: 'a', destinationParentId: 'b', currentIndex: 0, requestedIndex: 9, destinationLength: 4 }), 4, 'clamps cross-parent boundary without adjustment');
    assert.throws(() => computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: -1 }), RangeError);
    assert.throws(() => computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: 1.5 }), TypeError);
    assert.throws(() => computeBookmarkMoveIndex({ ...common, currentIndex: -1, requestedIndex: 1 }), RangeError);
    assert.throws(() => computeBookmarkMoveIndex({ ...common, currentIndex: 0, requestedIndex: 1, destinationLength: -1 }), RangeError);
    assert.throws(() => computeBookmarkMoveIndex({ ...common, currentParentId: '', currentIndex: 0, requestedIndex: 1 }), TypeError);
    // Same-parent currentIndex must be a valid pre-removal index inside the stated destination length (0..destinationLength - 1); a stale out-of-range source index is rejected instead of producing a bogus result.
    assert.throws(() => computeBookmarkMoveIndex({ currentParentId: 'p', destinationParentId: 'p', currentIndex: 4, requestedIndex: 99, destinationLength: 4 }), RangeError, 'same-parent currentIndex equal to destinationLength is invalid');
    // Cross-parent sources live in another parent, so a larger source index relative to destinationLength remains valid.
    assert.equal(computeBookmarkMoveIndex({ currentParentId: 'p', destinationParentId: 'q', currentIndex: 4, requestedIndex: 99, destinationLength: 4 }), 4, 'cross-parent source index is not bounded by destinationLength');
});

test('computeBookmarkMoveIndex clamps to pre-removal bounds while BookmarkGateway.move forwards caller index unchanged', async () => {
    requireGatewayExports();
    const simulator = new ChromeBookmarkSimulator();
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const root = await gateway.create({ parentId: '1', title: 'Forward bounds root' });
    const children = [];
    for (const name of ['A', 'B', 'C', 'D']) children.push(await gateway.create({ parentId: root.id, title: name, url: `https://${name.toLowerCase()}.example/` }));
    const [first] = children;
    const destinationLength = (await gateway.getChildren(root.id)).length;
    assert.equal(destinationLength, 4);
    // Move A (currentIndex 0) to requested pre-removal index 3: valid bounds [0, 4], expected POST-removal index 2.
    const expectedPostRemovalIndex = computeBookmarkMoveIndex({ currentParentId: root.id, currentIndex: 0, destinationParentId: root.id, requestedIndex: 3, destinationLength });
    assert.equal(expectedPostRemovalIndex, 2);
    // Spy on the simulator move call to prove the gateway passes the caller's API index rather than the computed post-removal index.
    const originalMove = simulator.move.bind(simulator);
    const forwardedDestinations = [];
    simulator.move = async (id, destination) => {
        forwardedDestinations.push({ id, ...destination });
        return originalMove(id, destination);
    };
    const moved = await gateway.move(first.id, { parentId: root.id, index: 3 });
    assert.deepEqual(forwardedDestinations, [{ id: first.id, parentId: root.id, index: 3 }], 'gateway forwards caller pre-removal index unchanged');
    assert.equal(moved.index, expectedPostRemovalIndex, 'Chrome returns the expected post-removal index');
    assert.deepEqual((await gateway.getChildren(root.id)).map(node => node.title), ['B', 'C', 'A', 'D']);
});

test('simulator generates string bookmark IDs, applies pre-removal moves, and emits event records', async () => {
    const simulator = new ChromeBookmarkSimulator();
    const root = await simulator.create({ parentId: '1', title: 'Sim root' });
    assert.equal(typeof root.id, 'string');
    assert.ok(root.id.length > 0);
    const a = await simulator.create({ parentId: root.id, title: 'A', url: 'https://a.example/' });
    const b = await simulator.create({ parentId: root.id, title: 'B', url: 'https://b.example/' });
    const c = await simulator.create({ parentId: root.id, title: 'C', url: 'https://c.example/' });
    const d = await simulator.create({ parentId: root.id, title: 'D', url: 'https://d.example/' });
    for (const node of [root, a, b, c, d]) {
        assert.equal(typeof node.id, 'string');
        assert.ok(node.id.length > 0);
        assert.notEqual(node.id, '');
    }
    assert.equal(new Set([root.id, a.id, b.id, c.id, d.id]).size, 5, 'generated IDs are unique');
    const titles = async () => (await simulator.getChildren(root.id)).map(node => node.title);
    assert.deepEqual(await titles(), ['A', 'B', 'C', 'D']);
    assert.deepEqual(simulator.events.map(event => event.type), ['created', 'created', 'created', 'created', 'created']);
    assert.equal(simulator.events[1].bookmarkId, a.id);
    assert.equal(simulator.events[1].bookmark.parentId, root.id);
    assert.equal(simulator.events[1].bookmark.title, 'A');

    // Forward same-parent move: requested pre-removal index 2 becomes final index 1 (BACD).
    const forward = await simulator.move(a.id, { parentId: root.id, index: 2 });
    assert.equal(forward.index, 1);
    assert.deepEqual(await titles(), ['B', 'A', 'C', 'D']);
    const forwardEvent = simulator.events.at(-1);
    assert.equal(forwardEvent.type, 'moved');
    assert.equal(forwardEvent.bookmarkId, a.id);
    assert.deepEqual(forwardEvent.moveInfo, { parentId: root.id, index: 1, oldParentId: root.id, oldIndex: 0 });

    // Backward same-parent move: D moves from index 3 to index 0.
    const backward = await simulator.move(d.id, { parentId: root.id, index: 0 });
    assert.equal(backward.index, 0);
    assert.deepEqual(await titles(), ['D', 'B', 'A', 'C']);
    assert.deepEqual(simulator.events.at(-1).moveInfo, { parentId: root.id, index: 0, oldParentId: root.id, oldIndex: 3 });

    // Forward boundary: moving the first item to children.length appends it; no-op same-position move emits no event.
    const boundary = await simulator.move(d.id, { parentId: root.id, index: 4 });
    assert.equal(boundary.index, 3);
    assert.deepEqual(await titles(), ['B', 'A', 'C', 'D']);
    const eventCountBeforeNoop = simulator.events.length;
    const noop = await simulator.move(a.id, { parentId: root.id, index: 2 });
    assert.equal(noop.index, 1);
    assert.deepEqual(await titles(), ['B', 'A', 'C', 'D']);
    assert.equal(simulator.events.length, eventCountBeforeNoop, 'no-op move does not emit an event');

    // Cross-parent move inserts at the exact destination index without same-parent adjustment.
    const folder = await simulator.create({ parentId: root.id, title: 'Folder' });
    const other = await simulator.create({ parentId: folder.id, title: 'Other', url: 'https://o.example/' });
    const movedCross = await simulator.move(a.id, { parentId: folder.id, index: 0 });
    assert.equal(movedCross.parentId, folder.id);
    assert.equal(movedCross.index, 0);
    assert.deepEqual((await simulator.getChildren(folder.id)).map(node => node.title), ['A', 'Other']);
    assert.deepEqual(await titles(), ['B', 'C', 'D', 'Folder']);
    assert.deepEqual(simulator.events.at(-1).moveInfo, { parentId: folder.id, index: 0, oldParentId: root.id, oldIndex: 1 });

    // Boundary and validation errors match Chromium's rejection surface.
    await assert.rejects(simulator.move(b.id, { parentId: root.id, index: 10 }), /Index out of bounds/);
    await assert.rejects(simulator.move(b.id, { parentId: root.id, index: -1 }), /at least 0/);
    await assert.rejects(simulator.move(folder.id, { parentId: folder.id, index: 0 }), /itself|descendant/);
    await assert.rejects(simulator.remove(folder.id), /non-empty folder/);

    // Update preserves the bookmark ID in place and emits the changed fields.
    const updated = await simulator.update(b.id, { title: 'B renamed', url: 'https://b2.example/' });
    assert.equal(updated.id, b.id);
    assert.equal(updated.title, 'B renamed');
    assert.equal(updated.url, 'https://b2.example/');
    const changedEvent = simulator.events.at(-1);
    assert.equal(changedEvent.type, 'changed');
    assert.equal(changedEvent.bookmarkId, b.id);
    assert.deepEqual(changedEvent.changeInfo, { title: 'B renamed', url: 'https://b2.example/' });
    assert.deepEqual((await simulator.getChildren(root.id)).map(node => node.id), [b.id, c.id, d.id, folder.id]);

    // Leaf removal emits removeInfo with parent/index/node fields; getSubTree returns nested children.
    const removedId = c.id;
    await simulator.remove(removedId);
    const removedEvent = simulator.events.at(-1);
    assert.equal(removedEvent.type, 'removed');
    assert.equal(removedEvent.bookmarkId, removedId);
    assert.equal(removedEvent.removeInfo.parentId, root.id);
    assert.equal(removedEvent.removeInfo.index, 1);
    assert.equal(removedEvent.removeInfo.node.id, removedId);
    assert.equal(removedEvent.removeInfo.node.title, 'C');
    const subtree = await simulator.getSubTree(folder.id);
    assert.equal(subtree[0].id, folder.id);
    assert.deepEqual(subtree[0].children.map(child => child.title), ['A', 'Other']);

    // Listener dispatch matches Chrome arguments and unsubscribe stops delivery.
    const seen = [];
    const listener = (id, info) => seen.push({ id, info });
    simulator.onMoved.addListener(listener);
    await simulator.move(d.id, { parentId: root.id, index: 0 });
    simulator.onMoved.removeListener(listener);
    await simulator.move(d.id, { parentId: root.id, index: 2 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, d.id);
    assert.deepEqual(seen[0].info, { parentId: root.id, index: 0, oldParentId: root.id, oldIndex: 1 });
});

test('BookmarkGateway returns immutable snapshots and delegates every operation with context', async () => {
    requireGatewayExports();
    const { simulator, gateway } = createGateway();
    const root = await gateway.create({ parentId: '1', title: 'Gateway root' });
    assert.equal(typeof root.id, 'string');
    assert.ok(Object.isFrozen(root), 'create result snapshot is frozen');
    assert.throws(() => { root.title = 'mutated'; }, TypeError, 'snapshots reject mutation');
    const first = await gateway.create({ parentId: root.id, title: 'First', url: 'https://first.example/' });
    const second = await gateway.create({ parentId: root.id, title: 'Second', url: 'https://second.example/' });

    const fetched = await gateway.get(first.id);
    assert.equal(fetched.id, first.id);
    assert.equal(fetched.title, 'First');
    assert.equal(fetched.url, 'https://first.example/');
    assert.equal(fetched.parentId, root.id);
    assert.ok(Object.isFrozen(fetched));
    const fetchedMany = await gateway.get([second.id, first.id]);
    assert.deepEqual(fetchedMany.map(node => node.title), ['Second', 'First']);
    assert.ok(Object.isFrozen(fetchedMany));
    assert.ok(Object.isFrozen(fetchedMany[0]));
    const children = await gateway.getChildren(root.id);
    assert.deepEqual(children.map(node => node.title), ['First', 'Second']);
    assert.ok(Object.isFrozen(children));
    assert.ok(Object.isFrozen(children[0]));
    // Returning snapshots must not leak simulator node references.
    try { fetchedMany[0].title = 'forged'; } catch { /* frozen assignment throws in strict mode */ }
    assert.equal((await simulator.get(second.id))[0].title, 'Second');

    const updated = await gateway.update(first.id, { title: 'First updated', url: 'https://first2.example/' });
    assert.equal(updated.id, first.id, 'update keeps the same bookmark ID');
    assert.equal(updated.title, 'First updated');
    assert.equal(updated.url, 'https://first2.example/');
    assert.deepEqual((await gateway.get(first.id)).url, 'https://first2.example/');

    const moved = await gateway.move(first.id, { parentId: root.id, index: 2 });
    assert.equal(moved.id, first.id);
    assert.equal(moved.index, 1, 'gateway exposes Chromium pre-removal move semantics');
    assert.deepEqual((await gateway.getChildren(root.id)).map(node => node.title), ['Second', 'First updated']);

    const tree = await gateway.getSubTree(root.id);
    assert.equal(tree.id, root.id);
    assert.equal(tree.children.length, 2);
    assert.ok(Object.isFrozen(tree.children));
    assert.ok(Object.isFrozen(tree.children[0]));

    await gateway.remove(second.id);
    assert.deepEqual((await gateway.getChildren(root.id)).map(node => node.id), [first.id]);

    // Every failed operation surfaces as BookmarkGatewayError carrying operation context and the original cause.
    const missingCases = [
        ['get', () => gateway.get('missing-id'), 'missing-id'],
        ['getChildren', () => gateway.getChildren('missing-parent'), 'missing-parent'],
        ['getSubTree', () => gateway.getSubTree('missing-subtree'), 'missing-subtree'],
        ['create', () => gateway.create({ parentId: 'missing-parent', title: 'Nope', url: 'https://nope.example/' }), 'missing-parent'],
        ['update', () => gateway.update('missing-id', { title: 'Nope' }), 'missing-id'],
        ['move', () => gateway.move('missing-id', { parentId: root.id, index: 0 }), 'missing-id'],
        ['remove', () => gateway.remove('missing-id'), 'missing-id']
    ];
    for (const [operation, invoke, id] of missingCases) {
        await assert.rejects(invoke, error => {
            assert.ok(error instanceof BookmarkGatewayError, `${operation} rejects with BookmarkGatewayError`);
            assert.equal(error.name, 'BookmarkGatewayError');
            assert.equal(error.operation, operation);
            assert.ok(error.message.includes(operation), `message names ${operation}`);
            assert.ok(error.message.includes(id), `message includes ${id}`);
            assert.ok(error.cause instanceof Error, 'original error is preserved as cause');
            return true;
        });
    }
    await assert.rejects(() => gateway.move(first.id, { parentId: root.id, index: 99 }), error => {
        assert.ok(error instanceof BookmarkGatewayError);
        assert.equal(error.operation, 'move');
        assert.equal(error.bookmarkId, first.id);
        assert.match(error.message, /Index out of bounds/);
        return true;
    });
    await assert.rejects(() => gateway.update(root.id, { url: 'https://not-a-folder.example/' }), error => {
        assert.ok(error instanceof BookmarkGatewayError);
        assert.equal(error.operation, 'update');
        assert.match(error.message, /folder/);
        return true;
    });
});

test('BookmarkGateway.getSubTree is only invoked explicitly, never by move/update/other helpers', async () => {
    requireGatewayExports();
    const { simulator, gateway } = createGateway();
    const root = await gateway.create({ parentId: '1', title: 'Call count root' });
    const a = await gateway.create({ parentId: root.id, title: 'A', url: 'https://a.example/' });
    const b = await gateway.create({ parentId: root.id, title: 'B', url: 'https://b.example/' });
    let getSubTreeCalls = 0;
    const originalGetSubTree = simulator.getSubTree.bind(simulator);
    simulator.getSubTree = async (...args) => {
        getSubTreeCalls++;
        return originalGetSubTree(...args);
    };
    await gateway.get(a.id);
    await gateway.get([a.id, b.id]);
    await gateway.getChildren(root.id);
    await gateway.update(a.id, { title: 'A2' });
    await gateway.move(a.id, { parentId: root.id, index: 2 });
    await gateway.move(b.id, { parentId: root.id, index: 0 });
    const extra = await gateway.create({ parentId: root.id, title: 'C', url: 'https://c.example/' });
    await gateway.remove(extra.id);
    assert.equal(getSubTreeCalls, 0, 'ordinary gateway helpers never read the subtree');
    const tree = await gateway.getSubTree(root.id);
    assert.equal(getSubTreeCalls, 1, 'explicit getSubTree performs exactly one subtree read');
    assert.equal(tree.id, root.id);
    assert.equal(tree.children.length, 2);
});

test('BookmarkGateway subscription helpers register, deliver and unsubscribe bookmark events', async () => {
    requireGatewayExports();
    const { gateway } = createGateway();
    const root = await gateway.create({ parentId: '1', title: 'Events root' });
    const seenCreated = [];
    const seenChanged = [];
    const unsubscribeCreated = gateway.onCreated((id, bookmark) => seenCreated.push({ id, title: bookmark.title }));
    const unsubscribeChanged = gateway.onChanged((id, changeInfo) => seenChanged.push({ id, changeInfo }));
    const tab = await gateway.create({ parentId: root.id, title: 'Tab', url: 'https://tab.example/' });
    await gateway.update(tab.id, { title: 'Tab updated' });
    unsubscribeCreated();
    unsubscribeChanged();
    await gateway.create({ parentId: root.id, title: 'Ignored', url: 'https://ignored.example/' });
    await gateway.update(tab.id, { title: 'After unsubscribe' });
    assert.deepEqual(seenCreated, [{ id: tab.id, title: 'Tab' }]);
    assert.deepEqual(seenChanged, [{ id: tab.id, changeInfo: { title: 'Tab updated' } }]);
    assert.throws(() => gateway.onCreated('not-a-function'), TypeError);
    const subscribeOnce = gateway.onRemoved(() => {});
    subscribeOnce();
    subscribeOnce(); // idempotent unsubscribe
});

test('BookmarkGateway reports unavailable chrome.bookmarks APIs without swallowing', async () => {
    requireGatewayExports();
    assert.throws(() => new BookmarkGateway({}), TypeError);
    const gateway = new BookmarkGateway({ chrome: {} });
    await assert.rejects(() => gateway.get('x'), error => {
        assert.ok(error instanceof BookmarkGatewayError);
        assert.equal(error.operation, 'get');
        assert.match(error.message, /chrome\.bookmarks\.get is unavailable/);
        return true;
    });
    await assert.rejects(() => gateway.getChildren('x'), BookmarkGatewayError);
    await assert.rejects(() => gateway.create({ parentId: '1', title: 'x', url: 'https://x.example/' }), BookmarkGatewayError);
    assert.throws(() => gateway.onCreated(() => {}), BookmarkGatewayError);
});

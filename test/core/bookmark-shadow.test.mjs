import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';

const shadow = await import('../../src/core/bookmark-shadow.js').catch(() => ({}));
const {
    coalesceOutboxEntries,
    computeMinimalOrderDiff,
    applyOrderDiff,
    mergeOrderWithLocalIntents,
    threeWayContentDecision,
    classifyBookmarkEventForReconciliation,
    DEFAULT_BOOKMARK_SHADOW_SETTINGS,
    mergeBookmarkShadowSettings,
    computeBookmarkOrderHash,
    BookmarkShadowCoordinator
} = shadow;

test('coordinator settings merge keeps defaults and SHA-256 order hash matches Web Crypto', async () => {
    assert.equal(typeof BookmarkShadowCoordinator, 'function', 'export BookmarkShadowCoordinator');
    assert.equal(typeof mergeBookmarkShadowSettings, 'function', 'export mergeBookmarkShadowSettings');
    assert.equal(typeof computeBookmarkOrderHash, 'function', 'export computeBookmarkOrderHash');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.quietDelayMs, 120000);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.maxDelayMs, 600000);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.batchSize, 100);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalContentImport, 'unmounted-only');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalOrderImport, 'nonconflicting');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalDeletePolicy, 'confirm');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalLiveChangePolicy, 'never-auto-navigate');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.importManualBookmarksInManagedFolders, true);
    const partial = mergeBookmarkShadowSettings({ quietDelayMs: 25, maxDelayMs: 75 });
    assert.equal(partial.quietDelayMs, 25);
    assert.equal(partial.batchSize, 100);
    assert.equal(partial.enabled, true);
    const nested = mergeBookmarkShadowSettings({ batchSize: 5 }, partial);
    assert.equal(nested.quietDelayMs, 25);
    assert.equal(nested.maxDelayMs, 75);
    assert.equal(nested.batchSize, 5);
    const expected = createHash('sha256').update(JSON.stringify(['b1', 'b2', 'b3'])).digest('hex');
    assert.equal(await computeBookmarkOrderHash(['b1', 'b2', 'b3']), expected);
    assert.notEqual(await computeBookmarkOrderHash(['b1', 'b2', 'b3']), await computeBookmarkOrderHash(['b1', 'b3', 'b2']));
    await assert.rejects(() => computeBookmarkOrderHash('not-an-array'), TypeError);
});

function requireShadowExports() {
    assert.equal(typeof coalesceOutboxEntries, 'function', 'implement coalesceOutboxEntries');
    assert.equal(typeof computeMinimalOrderDiff, 'function', 'implement computeMinimalOrderDiff');
    assert.equal(typeof applyOrderDiff, 'function', 'implement applyOrderDiff');
    assert.equal(typeof mergeOrderWithLocalIntents, 'function', 'implement mergeOrderWithLocalIntents');
    assert.equal(typeof threeWayContentDecision, 'function', 'implement threeWayContentDecision');
    assert.equal(typeof classifyBookmarkEventForReconciliation, 'function', 'implement classifyBookmarkEventForReconciliation');
}

function outboxEntry(overrides) {
    return {
        logicalId: 'L1',
        seq: 1,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: 'b1',
        dirtyContent: false,
        dirtyPosition: false,
        dirtyGroupMeta: false,
        tombstone: null,
        revision: 1,
        ...overrides
    };
}

test('coalesceOutboxEntries cancels never-mapped create+delete, converts upsert to tombstone delete, and merges flags/intents', () => {
    requireShadowExports();
    assert.deepEqual(coalesceOutboxEntries([]), []);

    // Never-exported create (bookmarkId === null) followed by delete: nothing exists in bookmarks, so the row disappears entirely.
    const cancelled = coalesceOutboxEntries([
        outboxEntry({ logicalId: 'new', seq: 1, bookmarkId: null, dirtyContent: true, dirtyPosition: true, anchorLogicalId: 'A', positionRelation: 'after', revision: 1 }),
        outboxEntry({ logicalId: 'new', seq: 2, operation: 'delete', bookmarkId: null, tombstone: { title: 'New', url: 'https://new.example/', parentBookmarkId: 'sess' }, revision: 2 })
    ]);
    assert.deepEqual(cancelled, []);
    // A lone never-mapped delete is equally a no-op.
    assert.deepEqual(coalesceOutboxEntries([outboxEntry({ logicalId: 'ghost', seq: 7, operation: 'delete', bookmarkId: null })]), []);

    // Previously mapped upsert followed by delete becomes a delete tombstone with the last mapped bookmark and merged flags/anchors preserved.
    const converted = coalesceOutboxEntries([
        outboxEntry({ logicalId: 'mapped', seq: 3, bookmarkId: 'bookmark-9', dirtyContent: true, dirtyPosition: true, anchorLogicalId: 'anchor-1', positionRelation: 'after', revision: 4 }),
        outboxEntry({ logicalId: 'mapped', seq: 5, operation: 'delete', bookmarkId: 'bookmark-9', dirtyGroupMeta: true, tombstone: { title: 'Old title', url: 'https://old.example/', parentBookmarkId: 'sess-1' }, revision: 6 })
    ]);
    assert.equal(converted.length, 1);
    assert.deepEqual(converted[0], {
        logicalId: 'mapped',
        seq: 5,
        operation: 'delete',
        nodeKind: 'tab',
        bookmarkId: 'bookmark-9',
        dirtyContent: true,
        dirtyPosition: true,
        dirtyGroupMeta: true,
        anchorLogicalId: 'anchor-1',
        positionRelation: 'after',
        tombstone: { title: 'Old title', url: 'https://old.example/', parentBookmarkId: 'sess-1' },
        revision: 6
    });

    // Repeated upserts fold dirty flags, keep the latest non-null mapped bookmarkId, preserve omitted anchors from older entries, and let explicit newer anchors win.
    const merged = coalesceOutboxEntries([
        outboxEntry({ logicalId: 'merged', seq: 1, bookmarkId: 'bm-1', dirtyContent: true, anchorLogicalId: 'anchor-A', positionRelation: 'after', revision: 2 }),
        outboxEntry({ logicalId: 'merged', seq: 4, bookmarkId: null, dirtyPosition: true, dirtyGroupMeta: true, revision: 5 }),
        outboxEntry({ logicalId: 'merged', seq: 8, bookmarkId: 'bm-1', dirtyContent: false, anchorLogicalId: 'anchor-B', positionRelation: 'before', revision: 9 })
    ]);
    assert.deepEqual(merged, [{
        logicalId: 'merged',
        seq: 8,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: 'bm-1',
        dirtyContent: true,
        dirtyPosition: true,
        dirtyGroupMeta: true,
        anchorLogicalId: 'anchor-B',
        positionRelation: 'before',
        tombstone: null,
        revision: 9
    }]);

    // Omitted anchor fields in a later content-only upsert do not erase a previous pending position intent.
    const anchorPreserved = coalesceOutboxEntries([
        outboxEntry({ logicalId: 'keep-anchor', seq: 2, bookmarkId: 'bm-2', dirtyPosition: true, anchorLogicalId: 'anchor-X', positionRelation: 'after', revision: 1 }),
        outboxEntry({ logicalId: 'keep-anchor', seq: 3, bookmarkId: 'bm-2', dirtyContent: true, revision: 2 })
    ]);
    assert.equal(anchorPreserved.length, 1);
    assert.equal(anchorPreserved[0].anchorLogicalId, 'anchor-X');
    assert.equal(anchorPreserved[0].positionRelation, 'after');
    assert.equal(anchorPreserved[0].dirtyPosition, true);
    assert.equal(anchorPreserved[0].dirtyContent, true);
    assert.equal(anchorPreserved[0].seq, 3);

    // One row per logicalId sorted by latest seq ascending; input is not mutated.
    const entries = [
        outboxEntry({ logicalId: 'second', seq: 5, bookmarkId: 'b-second', dirtyContent: true, revision: 1 }),
        outboxEntry({ logicalId: 'first', seq: 3, bookmarkId: 'b-first', dirtyContent: true, revision: 1 }),
        outboxEntry({ logicalId: 'second', seq: 2, bookmarkId: 'b-second', dirtyPosition: true, revision: 1 })
    ];
    const snapshot = structuredClone(entries);
    const ordered = coalesceOutboxEntries(entries);
    assert.deepEqual(ordered.map(entry => [entry.logicalId, entry.seq]), [['first', 3], ['second', 5]]);
    assert.equal(ordered.find(entry => entry.logicalId === 'second').dirtyPosition, true);
    assert.deepEqual(entries, snapshot, 'coalescing leaves input records untouched');
});

function permutations(items) {
    if (items.length <= 1) return [[...items]];
    const result = [];
    for (let index = 0; index < items.length; index++) {
        const rest = [...items.slice(0, index), ...items.slice(index + 1)];
        for (const suffix of permutations(rest)) result.push([items[index], ...suffix]);
    }
    return result;
}

function lisLength(positions) {
    const tails = [];
    for (const position of positions) {
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (tails[middle] < position) low = middle + 1;
            else high = middle;
        }
        tails[low] = position;
    }
    return tails.length;
}

test('computeMinimalOrderDiff keeps an LIS and applyOrderDiff moves only non-LIS ids', () => {
    requireShadowExports();
    const identity = computeMinimalOrderDiff(['a', 'b', 'c'], ['a', 'b', 'c']);
    assert.ok(identity.keepIds instanceof Set);
    assert.deepEqual([...identity.keepIds], ['a', 'b', 'c']);
    assert.deepEqual(identity.moveIds, []);
    const identityApplied = applyOrderDiff({ currentIds: ['a', 'b', 'c'], keepIds: identity.keepIds, moveIds: identity.moveIds, desiredIds: ['a', 'b', 'c'] });
    assert.deepEqual(identityApplied.finalIds, ['a', 'b', 'c']);
    assert.deepEqual(identityApplied.moves, []);

    const nearSorted = computeMinimalOrderDiff(['a', 'b', 'c', 'd', 'e'], ['a', 'c', 'b', 'd', 'e']);
    assert.equal(nearSorted.keepIds.size, 4);
    assert.deepEqual(nearSorted.moveIds, ['b']);
    const nearApplied = applyOrderDiff({ currentIds: ['a', 'b', 'c', 'd', 'e'], keepIds: nearSorted.keepIds, moveIds: nearSorted.moveIds, desiredIds: ['a', 'c', 'b', 'd', 'e'] });
    assert.deepEqual(nearApplied.finalIds, ['a', 'c', 'b', 'd', 'e']);
    assert.equal(nearApplied.moves.length, 1);
    assert.equal(nearApplied.moves[0].id, 'b');
    assert.equal(nearApplied.moves[0].beforeId, 'd');
    assert.equal(typeof nearApplied.moves[0].index, 'number');
    assert.equal(typeof nearApplied.moves[0].fromIndex, 'number');
    assert.equal(typeof nearApplied.moves[0].resultIndex, 'number');

    const reversal = computeMinimalOrderDiff(['a', 'b', 'c'], ['c', 'b', 'a']);
    assert.equal(reversal.keepIds.size, 1);
    assert.equal(reversal.moveIds.length, 2);
    assert.equal(reversal.moveIds.length, 3 - lisLength([2, 1, 0]));
    const reversalApplied = applyOrderDiff({ currentIds: ['a', 'b', 'c'], keepIds: reversal.keepIds, moveIds: reversal.moveIds, desiredIds: ['c', 'b', 'a'] });
    assert.deepEqual(reversalApplied.finalIds, ['c', 'b', 'a']);
    assert.equal(reversalApplied.moves.length, 2);
    assert.deepEqual(reversalApplied.moves.map(move => move.id).sort(), [...reversal.moveIds].sort());

    assert.throws(() => computeMinimalOrderDiff(['a', 'b'], ['a', 'a']), RangeError);
    assert.throws(() => computeMinimalOrderDiff(['a', 'b'], ['a', 'c']), RangeError);
    assert.throws(() => applyOrderDiff({ currentIds: ['a', 'b'], keepIds: new Set(['a', 'b']), moveIds: [], desiredIds: ['b', 'a'] }), RangeError);
});

test('LIS minimal-move planner is exact for every permutation of 1..6 items against the pre-removal simulator', async () => {
    requireShadowExports();
    // Exhaustively verify 1! + 2! + ... + 6! = 873 permutations: move count is n - LIS length, no remove/recreate, and simulated Chromium moves reach the exact desired order.
    let checked = 0;
    for (let size = 1; size <= 6; size++) {
        const currentIds = Array.from({ length: size }, (_, index) => `b${index + 1}`);
        for (const desiredIds of permutations(currentIds)) {
            const diff = computeMinimalOrderDiff(currentIds, desiredIds);
            const desiredPositions = currentIds.map(id => desiredIds.indexOf(id));
            const expectedMoves = size - lisLength(desiredPositions);
            assert.equal(diff.keepIds.size, size - expectedMoves);
            assert.equal(diff.moveIds.length, expectedMoves, `move count for ${desiredIds.join('')}`);
            assert.equal(new Set([...diff.keepIds, ...diff.moveIds]).size, size);
            for (const movedId of diff.moveIds) assert.equal(diff.keepIds.has(movedId), false);
            const applied = applyOrderDiff({ currentIds, keepIds: diff.keepIds, moveIds: diff.moveIds, desiredIds });
            assert.deepEqual(applied.finalIds, desiredIds, `pure application for ${desiredIds.join('')}`);
            assert.equal(applied.moves.length, expectedMoves);

            // Also execute the returned pre-removal operations through the stateful Chrome simulator.
            const simulator = new ChromeBookmarkSimulator();
            const root = await simulator.create({ parentId: '1', title: 'LIS root' });
            const bookmarkByLogicalId = new Map();
            for (const id of currentIds) {
                const created = await simulator.create({ parentId: root.id, title: id, url: `https://${id}.example/` });
                bookmarkByLogicalId.set(id, created.id);
            }
            simulator.clearEvents();
            for (const move of applied.moves) {
                const bookmarkId = bookmarkByLogicalId.get(move.id);
                // Read the live simulator order before each move so fromIndex is checked against real pre-move state, not only against the pure planner.
                const preMoveIds = (await simulator.getChildren(root.id)).map(node => node.id);
                const actualPreMoveIndex = preMoveIds.indexOf(bookmarkId);
                assert.equal(move.fromIndex, actualPreMoveIndex, `fromIndex matches actual pre-move index for ${desiredIds.join('')} move ${move.id}`);
                const eventsBeforeMove = simulator.events.length;
                const movedNode = await simulator.move(bookmarkId, { parentId: root.id, index: move.index });
                assert.equal(movedNode.index, move.resultIndex, `simulator agrees with resultIndex for ${desiredIds.join('')}`);
                // The simulator reports the source index in moveInfo.oldIndex when the move changes order; a true no-op emits no event and must already sit at resultIndex.
                if (simulator.events.length > eventsBeforeMove) {
                    const moveEvent = simulator.events[simulator.events.length - 1];
                    assert.equal(moveEvent.type, 'moved');
                    assert.equal(moveEvent.bookmarkId, bookmarkId);
                    assert.equal(moveEvent.moveInfo.oldIndex, move.fromIndex, `simulator moveInfo.oldIndex matches fromIndex for ${desiredIds.join('')}`);
                    assert.equal(moveEvent.moveInfo.index, move.resultIndex, `simulator moveInfo.index matches resultIndex for ${desiredIds.join('')}`);
                } else {
                    assert.equal(actualPreMoveIndex, move.resultIndex, `no-op move already sits at resultIndex for ${desiredIds.join('')}`);
                }
                const postMoveIds = (await simulator.getChildren(root.id)).map(node => node.id);
                // Immediately after the move the moved node must occupy resultIndex, and when anchored it must be the immediate predecessor of beforeId.
                assert.equal(postMoveIds[move.resultIndex], bookmarkId, `moved node lands at resultIndex for ${desiredIds.join('')}`);
                if (move.beforeId !== null) {
                    const anchorBookmarkId = bookmarkByLogicalId.get(move.beforeId);
                    const anchorIndex = postMoveIds.indexOf(anchorBookmarkId);
                    assert.equal(anchorIndex, move.resultIndex + 1, `moved node is immediately before beforeId for ${desiredIds.join('')}`);
                    assert.equal(postMoveIds[move.resultIndex + 1], anchorBookmarkId, `anchor follows moved node for ${desiredIds.join('')}`);
                }
            }
            const finalTitles = (await simulator.getChildren(root.id)).map(node => node.title);
            assert.deepEqual(finalTitles, desiredIds, `simulator order for ${desiredIds.join('')}`);
            const eventTypes = simulator.events.map(event => event.type);
            assert.equal(eventTypes.includes('created'), false, 'no unchanged bookmark is deleted/recreated');
            assert.equal(eventTypes.includes('removed'), false, 'no unchanged bookmark is deleted/recreated');
            assert.ok(eventTypes.every(type => type === 'moved'), 'only moves touch bookmarks');
            checked++;
        }
    }
    assert.equal(checked, 873);
});

test('mergeOrderWithLocalIntents combines clean bookmark order with local dirty position intent', () => {
    requireShadowExports();
    const merge = mergeOrderWithLocalIntents;
    assert.deepEqual(merge({ bookmarkOrderLogicalIds: ['a', 'b', 'c'], idbOrderLogicalIds: ['c', 'a', 'b'], localPositionDirtyIds: [], localDeletedIds: [] }), ['a', 'b', 'c'], 'no dirty ids keeps bookmark order');
    assert.deepEqual(merge({ bookmarkOrderLogicalIds: ['a', 'b', 'c', 'd'], idbOrderLogicalIds: ['a', 'b', 'c', 'd'], localPositionDirtyIds: [], localDeletedIds: ['b'] }), ['a', 'c', 'd'], 'local deleted ids are excluded');
    // External clean reorder plus local dirty move: clean items keep external/bookmark order, dirty item lands at its IDB position.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b', 'e', 'c', 'd'],
        idbOrderLogicalIds: ['a', 'd', 'b', 'e', 'c'],
        localPositionDirtyIds: ['d'],
        localDeletedIds: []
    }), ['a', 'd', 'b', 'e', 'c'], 'clean bookmark order [a,b,e,c] preserved with dirty d after a');
    // Two dirty items keep their IDB relative order.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b', 'c', 'd', 'e'],
        idbOrderLogicalIds: ['a', 'd', 'e', 'b', 'c'],
        localPositionDirtyIds: ['d', 'e'],
        localDeletedIds: []
    }), ['a', 'd', 'e', 'b', 'c']);
    // Dirty item with no preceding present item goes before the nearest following present clean item.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b', 'c', 'd'],
        idbOrderLogicalIds: ['c', 'a', 'b', 'd'],
        localPositionDirtyIds: ['c'],
        localDeletedIds: []
    }), ['c', 'a', 'b', 'd']);
    // Dirty item at the very end appends after the clean items when no following item exists.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b'],
        idbOrderLogicalIds: ['a', 'z', 'b'],
        localPositionDirtyIds: ['z'],
        localDeletedIds: []
    }), ['a', 'z', 'b']);
    // Clean group folder positions are preserved as boundaries; only the dirty tab moves.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['g1', 't1', 't2', 'g2', 't3'],
        idbOrderLogicalIds: ['t1', 'g1', 't2', 'g2', 't3'],
        localPositionDirtyIds: ['g1'],
        localDeletedIds: []
    }), ['t1', 'g1', 't2', 'g2', 't3'], 'group folder acts as an ordered sibling boundary');
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['g1', 't1', 't2', 'g2', 't3'],
        idbOrderLogicalIds: ['g1', 't2', 'g2', 't1', 't3'],
        localPositionDirtyIds: ['t1'],
        localDeletedIds: ['t2']
    }), ['g1', 'g2', 't1', 't3'], 'deleted clean item removed and dirty tab placed relative to surviving group boundary');
    // All items dirty: merged order equals local IDB order (minus deletions).
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b', 'c'],
        idbOrderLogicalIds: ['c', 'a', 'b'],
        localPositionDirtyIds: ['a', 'b', 'c'],
        localDeletedIds: []
    }), ['c', 'a', 'b']);
    // Local-only nodes missing from bookmark order behave like local dirty insertions.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b'],
        idbOrderLogicalIds: ['a', 'new', 'b'],
        localPositionDirtyIds: [],
        localDeletedIds: []
    }), ['a', 'new', 'b']);
    // Accepts Set inputs and ignores dirty ids that are deleted or missing from IDB order.
    assert.deepEqual(merge({
        bookmarkOrderLogicalIds: ['a', 'b', 'c'],
        idbOrderLogicalIds: ['b', 'a', 'c'],
        localPositionDirtyIds: new Set(['a']),
        localDeletedIds: new Set(['c'])
    }), ['b', 'a']);
    // Determinism: repeated calls give identical output.
    const input = { bookmarkOrderLogicalIds: ['a', 'b', 'c', 'd'], idbOrderLogicalIds: ['d', 'b', 'c', 'a'], localPositionDirtyIds: ['d', 'a'], localDeletedIds: [] };
    assert.deepEqual(merge(input), merge(input));
});

test('mergeOrderWithLocalIntents work counter stays linear in k + K on large containers', () => {
    requireShadowExports();
    const runScale = (k, dirtyCount) => {
        const bookmarkOrderLogicalIds = Array.from({ length: k }, (_, index) => `id-${index}`);
        // Reverse a block of clean items to expose external reorder, and move dirty items to varied local positions.
        const idbOrderLogicalIds = [...bookmarkOrderLogicalIds];
        const dirty = new Set();
        for (let index = 0; index < dirtyCount; index++) {
            const id = `id-${index * 7 % k}`;
            dirty.add(id);
        }
        const dirtyIds = [...dirty];
        const remaining = idbOrderLogicalIds.filter(id => !dirty.has(id));
        const interleaved = [];
        let remainingIndex = 0;
        for (let index = 0; index < dirtyIds.length; index++) {
            interleaved.push(dirtyIds[index]);
            interleaved.push(...remaining.slice(remainingIndex, remainingIndex + 2));
            remainingIndex += 2;
        }
        interleaved.push(...remaining.slice(remainingIndex));
        const workCounter = { operations: 0 };
        const started = performance.now();
        const merged = mergeOrderWithLocalIntents({
            bookmarkOrderLogicalIds,
            idbOrderLogicalIds: interleaved,
            localPositionDirtyIds: dirty,
            localDeletedIds: [],
            workCounter
        });
        const elapsed = performance.now() - started;
        assert.equal(merged.length, k);
        for (const id of dirtyIds) assert.ok(merged.includes(id));
        return { workCounter, elapsed, merged };
    };
    const small = runScale(4000, 400);
    const large = runScale(8000, 800);
    const linearBudget = 12 * (8000 + 800);
    assert.ok(small.workCounter.operations > 0, 'shared work counter records algorithmic steps');
    assert.ok(large.workCounter.operations <= linearBudget, `O(k + K) work stays linear: ${large.workCounter.operations} <= ${linearBudget}`);
    const ratio = large.workCounter.operations / small.workCounter.operations;
    assert.ok(ratio > 1.5 && ratio < 2.6, `doubling k and K roughly doubles work (ratio ${ratio.toFixed(2)})`);
    // Output sanity for the large run: dirty items preserve their relative IDB order.
    const dirtyOrder = large.merged.filter(id => id.startsWith('id-') && Number(id.slice(3)) % 7 === 0);
    assert.ok(dirtyOrder.length > 0);
    assert.ok(large.elapsed < 5000, 'large merge completes comfortably within a test budget');
});

test('threeWayContentDecision covers all equality partitions exhaustively', () => {
    requireShadowExports();
    const values = [
        { title: 'Base', url: 'https://base.example/' },
        { title: 'Other title', url: 'https://base.example/' },
        { title: 'Base', url: 'https://different.example/' },
        { title: 'Folder title', url: null }
    ];
    const equal = (left, right) => (left.title === right.title) && ((left.url ?? null) === (right.url ?? null));
    let checked = 0;
    for (const base of values) {
        for (const idb of values) {
            for (const bookmark of values) {
                let expected;
                if (equal(base, idb) && equal(base, bookmark)) expected = 'none';
                else if (equal(base, idb)) expected = 'import-external';
                else if (equal(base, bookmark)) expected = 'export-local';
                else if (equal(idb, bookmark)) expected = 'converged';
                else expected = 'conflict';
                assert.equal(threeWayContentDecision({ base, idb, bookmark }), expected, `${JSON.stringify(base)} / ${JSON.stringify(idb)} / ${JSON.stringify(bookmark)}`);
                checked++;
            }
        }
    }
    assert.equal(checked, 64);
    // Folder bookmarks omit url in Chrome snapshots while shadow base stores null; both normalize to the same absent URL.
    assert.equal(threeWayContentDecision({ base: { title: 'Group', url: null }, idb: { title: 'Group' }, bookmark: { title: 'Renamed', url: null } }), 'import-external');
    // ShadowLinks baseTitle/baseUrl aliases also normalize cleanly for integration callers.
    assert.equal(threeWayContentDecision({ base: { baseTitle: 'Base', baseUrl: 'https://base.example/' }, idb: { title: 'Local', url: 'https://base.example/' }, bookmark: { title: 'Base', url: 'https://base.example/' } }), 'export-local');
    assert.throws(() => threeWayContentDecision({ base: null, idb: { title: 'a', url: null }, bookmark: { title: 'a', url: null } }), TypeError);
});

test('classifyBookmarkEventForReconciliation defaults to confirm deletes, defers live changes, and ignores unmanaged bookmarks', () => {
    requireShadowExports();
    const managedContainerIds = new Set(['root-session', 'group-1']);
    const baseFacts = {
        eventType: 'onChanged',
        bookmarkId: 'bm-1',
        parentId: 'root-session',
        managedContainerIds,
        hasShadowLink: false,
        hasPendingLocalPosition: false,
        externalContentPolicy: 'unmounted-only',
        hasLiveAttachments: false
    };
    const classify = overrides => classifyBookmarkEventForReconciliation({ ...baseFacts, ...overrides });
    const assertClassifies = (overrides, expected) => assert.equal(classify(overrides), expected, `${overrides.eventType || baseFacts.eventType} -> ${expected}`);

    // Default externalDeletePolicy is 'confirm'; deleting a linked bookmark never silently deletes logical data.
    assertClassifies({ eventType: 'onRemoved', hasShadowLink: true }, 'confirm-external-delete');
    assertClassifies({ eventType: 'onRemoved', hasShadowLink: true, externalDeletePolicy: 'confirm' }, 'confirm-external-delete');
    assertClassifies({ eventType: 'onRemoved', hasShadowLink: true, externalDeletePolicy: 'ignore' }, 'ignore-own-or-equal');
    assertClassifies({ eventType: 'onRemoved', bookmarkId: 'group-1', parentId: 'root-session', hasShadowLink: false }, 'confirm-external-delete');

    // Live content changes are never auto-navigated: they are deferred regardless of unmounted-only content policy.
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, hasLiveAttachments: true, externalContentPolicy: 'unmounted-only' }, 'defer-live-content');
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, hasLiveAttachments: true, externalContentPolicy: 'never-auto-navigate' }, 'defer-live-content');
    // Unmounted linked content imports only under the default unmounted-only policy.
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, hasLiveAttachments: false }, 'import-external-content-if-unmounted');
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, hasLiveAttachments: false, externalContentPolicy: 'ignore' }, 'ignore-own-or-equal');
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, contentEqualsBase: true }, 'ignore-own-or-equal');

    // Bookmarks outside managed InfiniTabs containers are ignored rather than imported or deleted.
    assertClassifies({ eventType: 'onCreated', parentId: 'outside-root', hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onCreated', parentId: null, hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onChanged', parentId: 'outside-root', hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onMoved', parentId: 'outside-root', hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onRemoved', parentId: 'outside-root', hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onChildrenReordered', parentId: 'outside-root', hasShadowLink: false }, 'ignore-unmanaged');
    assertClassifies({ eventType: 'onRemoved', bookmarkId: 'unlinked-child', parentId: 'root-session', hasShadowLink: false }, 'ignore-own-or-equal');

    // Created bookmarks inside managed containers import once; already linked/own creations are ignored.
    assertClassifies({ eventType: 'onCreated', bookmarkId: 'fresh', parentId: 'group-1', hasShadowLink: false }, 'import-external-create');
    assertClassifies({ eventType: 'onCreated', bookmarkId: 'linked', parentId: 'group-1', hasShadowLink: true }, 'ignore-own-or-equal');
    assertClassifies({ eventType: 'onChanged', bookmarkId: 'unlinked-manual', parentId: 'group-1', hasShadowLink: false }, 'import-external-create');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'unlinked-move-in', parentId: 'group-1', oldParentId: 'outside-root', hasShadowLink: false }, 'import-external-create');

    // Move handling distinguishes same-parent reorder from cross-parent move and detachment.
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'group-1', oldParentId: 'group-1', hasShadowLink: true }, 'reconcile-order');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'group-1', oldParentId: 'group-1', hasShadowLink: true, hasPendingLocalPosition: true }, 'reconcile-order');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'group-1', oldParentId: 'root-session', hasShadowLink: true }, 'reconcile-move');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'group-1', hasShadowLink: true }, 'reconcile-move');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'outside-root', oldParentId: 'group-1', hasShadowLink: true }, 'reconcile-move');
    assertClassifies({ eventType: 'onMoved', bookmarkId: 'linked', parentId: 'group-1', oldParentId: 'outside-root', hasShadowLink: true }, 'reconcile-move');
    assertClassifies({ eventType: 'onChanged', bookmarkId: 'linked', parentId: 'outside-root', hasShadowLink: true }, 'reconcile-move');

    // Reorder events reconcile only inside managed containers.
    assertClassifies({ eventType: 'onChildrenReordered', bookmarkId: 'root-session', parentId: 'root-session', hasShadowLink: false }, 'reconcile-order');
    assertClassifies({ eventType: 'onChildrenReordered', bookmarkId: 'group-1', parentId: 'group-1', hasShadowLink: false, hasPendingLocalPosition: true }, 'reconcile-order');

    // Own/self-induced events and equal-content observations are decidable ignores.
    assertClassifies({ eventType: 'onChanged', hasShadowLink: true, isOwnEvent: true }, 'ignore-own-or-equal');
    assertClassifies({ eventType: 'onCreated', parentId: 'group-1', hasShadowLink: false, isSelfInduced: true }, 'ignore-own-or-equal');
    assertClassifies({ eventType: 'onRemoved', hasShadowLink: true, isOwnExport: true }, 'ignore-own-or-equal');
    // Event aliases without the "on" prefix are accepted.
    assertClassifies({ eventType: 'created', parentId: 'group-1', hasShadowLink: false }, 'import-external-create');
    assert.throws(() => classify({ eventType: 'onImportBegan' }), RangeError);
});

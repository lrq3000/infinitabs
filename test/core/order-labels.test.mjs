import test from 'node:test';
import assert from 'node:assert/strict';

import {
    LABEL_GAP,
    MAX_LABEL,
    RELABEL_BLOCK,
    initialLabel,
    labelBetween,
    labelAfterLast,
    computeRelabelAssignments
} from '../../src/core/order-labels.js';

test('label constants match the binding schema values', () => {
    assert.equal(LABEL_GAP, 1048576);
    assert.equal(MAX_LABEL, Number.MAX_SAFE_INTEGER);
    assert.equal(RELABEL_BLOCK, 64);
});

test('initialLabel assigns spaced import labels and rejects out-of-range indexes', () => {
    assert.equal(initialLabel(0), LABEL_GAP);
    assert.equal(initialLabel(1), LABEL_GAP * 2);
    assert.equal(initialLabel(3), LABEL_GAP * 4);
    const maxIndex = Math.floor(MAX_LABEL / LABEL_GAP) - 1;
    const maxLabel = initialLabel(maxIndex);
    assert.ok(maxLabel > 0 && maxLabel <= MAX_LABEL);
    assert.throws(() => initialLabel(maxIndex + 1), RangeError);
    assert.throws(() => initialLabel(-1), RangeError);
    assert.throws(() => initialLabel(1.5), RangeError);
});

test('labelBetween handles midpoint boundaries, virtual edges, and exhaustion', () => {
    assert.equal(labelBetween(null, null), Math.floor(MAX_LABEL / 2));
    assert.equal(labelBetween(null, 2), 1);
    assert.equal(labelBetween(0, 2), 1);
    assert.equal(labelBetween(2, 4), 3);
    assert.equal(labelBetween(10, 13), 11, 'midpoint rounds down with Math.floor');
    assert.equal(labelBetween(1, 2), null);
    assert.equal(labelBetween(0, 1), null);
    assert.equal(labelBetween(MAX_LABEL - 2, MAX_LABEL), MAX_LABEL - 1);
    assert.equal(labelBetween(MAX_LABEL - 1, MAX_LABEL), null);
    assert.equal(labelBetween(MAX_LABEL, null), null);
    assert.equal(labelBetween(5, 5), null);
    assert.equal(labelBetween(6, 5), null);
    assert.equal(labelBetween(-1, 5), null);
    assert.equal(labelBetween(0, MAX_LABEL + 1), null);
});

test('labelAfterLast appends by LABEL_GAP and reports overflow honestly', () => {
    assert.equal(labelAfterLast(null), LABEL_GAP);
    assert.equal(labelAfterLast(undefined), LABEL_GAP);
    assert.equal(labelAfterLast(1), 1 + LABEL_GAP);
    assert.equal(labelAfterLast(MAX_LABEL - LABEL_GAP), MAX_LABEL);
    assert.equal(labelAfterLast(MAX_LABEL - LABEL_GAP + 1), null);
    assert.equal(labelAfterLast(MAX_LABEL), null);
    assert.equal(labelAfterLast(-5), null);
});

test('computeRelabelAssignments produces unique strict interior labels in order', () => {
    const assignments = computeRelabelAssignments(['a', 'b', 'c'], 0, 100);
    assert.ok(assignments instanceof Map);
    assert.deepEqual([...assignments.entries()], [['a', 25], ['b', 50], ['c', 75]]);
    for (const label of assignments.values()) {
        assert.ok(label > 0 && label < 100);
    }

    const block = Array.from({ length: RELABEL_BLOCK }, (_, index) => `id-${index}`);
    const lower = 1000;
    const upper = lower + RELABEL_BLOCK + 1;
    const tight = computeRelabelAssignments(block, lower, upper);
    assert.equal(tight.size, RELABEL_BLOCK);
    const labels = [...tight.values()];
    assert.equal(labels[0], lower + 1);
    assert.equal(labels.at(-1), upper - 1);
    assert.equal(new Set(labels).size, RELABEL_BLOCK, 'relabel labels must be unique');
    for (let index = 1; index < labels.length; index += 1) {
        assert.ok(labels[index] > labels[index - 1]);
    }

    assert.equal(computeRelabelAssignments([], 0, 10).size, 0);
    assert.throws(() => computeRelabelAssignments(['a', 'b'], 0, 2), RangeError, 'step below one must be rejected');
    assert.throws(() => computeRelabelAssignments(['a', 'a'], 0, 10), TypeError);
    assert.throws(() => computeRelabelAssignments(['a'], 5, 5), RangeError);
    assert.throws(() => computeRelabelAssignments(['a'], -1, 5), RangeError);
});

/**
 * Simulates local relabel planning around an insertion point. The production pure functions perform all label math; this helper only models how many surrounding records the repository planner would fetch and rewrite.
 */
function insertWithLocalRelabel(order, insertPos, newId) {
    const leftLabel = insertPos > 0 ? order[insertPos - 1].label : null;
    const rightLabel = insertPos < order.length ? order[insertPos].label : null;
    const direct = labelBetween(leftLabel, rightLabel);
    if (direct !== null) {
        order.splice(insertPos, 0, { id: newId, label: direct });
        return { assigned: 1, blockSize: 1, relabeled: false };
    }
    const surroundingCount = Math.min(order.length, RELABEL_BLOCK - 1);
    let start = Math.max(0, insertPos - Math.floor(surroundingCount / 2));
    let end = Math.min(order.length, start + surroundingCount);
    if (end - start < surroundingCount) start = Math.max(0, end - surroundingCount);
    const lower = start > 0 ? order[start - 1].label : 0;
    const upper = end < order.length ? order[end].label : MAX_LABEL;
    const existingIds = order.slice(start, end).map(item => item.id);
    const insertInBlock = Math.min(Math.max(0, insertPos - start), existingIds.length);
    existingIds.splice(insertInBlock, 0, newId);
    const step = Math.floor((upper - lower) / (existingIds.length + 1));
    if (step >= 1) {
        const assignments = computeRelabelAssignments(existingIds, lower, upper);
        const updatedExisting = order.slice(start, end).map(item => ({ id: item.id, label: assignments.get(item.id) }));
        const newItem = { id: newId, label: assignments.get(newId) };
        updatedExisting.splice(insertInBlock, 0, newItem);
        order.splice(start, end - start, ...updatedExisting);
        return { assigned: assignments.size, blockSize: existingIds.length, relabeled: true };
    }
    // The simulated container boundary is exhausted; mirror the handoff's full-container recovery using fresh spacing from MAX_LABEL.
    const allIds = order.map(item => item.id);
    const insertAt = Math.min(insertPos, allIds.length);
    allIds.splice(insertAt, 0, newId);
    const assignments = computeRelabelAssignments(allIds, 0, MAX_LABEL);
    const rebuilt = order.map(item => ({ id: item.id, label: assignments.get(item.id) }));
    rebuilt.splice(insertAt, 0, { id: newId, label: assignments.get(newId) });
    order.splice(0, order.length, ...rebuilt);
    return { assigned: assignments.size, blockSize: allIds.length, relabeled: true, fullContainer: true };
}

test('10,000 adversarial repeated midpoint insertions stay ordered against an ID-array oracle with bounded relabel work', () => {
    const order = [
        { id: 'anchor-left', label: initialLabel(0) },
        { id: 'anchor-right', label: initialLabel(1) }
    ];
    const oracleIds = order.map(item => item.id);
    const insertPos = 1;
    const operations = 10000;
    let relabelCount = 0;
    let totalAssignments = 0;
    let maxLocalBlockSize = 0;
    let maxFullBlockSize = 0;
    let fullContainerRelabels = 0;

    for (let operation = 0; operation < operations; operation += 1) {
        const newId = `node-${operation}`;
        const result = insertWithLocalRelabel(order, insertPos, newId);
        oracleIds.splice(insertPos, 0, newId);
        totalAssignments += result.assigned;
        if (result.relabeled) relabelCount += 1;
        if (result.fullContainer) {
            fullContainerRelabels += 1;
            maxFullBlockSize = Math.max(maxFullBlockSize, result.blockSize);
        } else {
            maxLocalBlockSize = Math.max(maxLocalBlockSize, result.blockSize);
        }

        const inserted = order[insertPos];
        assert.equal(inserted.id, newId);
        const neighborLeft = order[insertPos - 1]?.label ?? 0;
        const neighborRight = order[insertPos + 1]?.label ?? MAX_LABEL;
        assert.ok(inserted.label > neighborLeft, `insertion ${operation} label must stay above its predecessor`);
        assert.ok(inserted.label < neighborRight, `insertion ${operation} label must stay below its successor`);
        if (result.fullContainer) {
            for (let index = 1; index < order.length; index += 1) {
                assert.ok(order[index].label > order[index - 1].label, 'full-container recovery must preserve total order');
            }
        } else if (result.relabeled) {
            const localStart = Math.max(1, insertPos - RELABEL_BLOCK);
            const localEnd = Math.min(order.length - 1, insertPos + RELABEL_BLOCK);
            for (let index = localStart; index <= localEnd; index += 1) {
                assert.ok(order[index].label > order[index - 1].label, 'local relabel must preserve immediate order');
            }
        }
        if (operation % 250 === 0) {
            const sortedIds = [...order].sort((left, right) => left.label - right.label).map(item => item.id);
            assert.deepEqual(sortedIds, oracleIds, `ordered ID-array oracle mismatch at operation ${operation}`);
        }
    }

    const finalSorted = [...order].sort((left, right) => left.label - right.label);
    assert.deepEqual(finalSorted.map(item => item.id), oracleIds, 'final sorted label order must equal the ordered ID-array oracle');
    assert.equal(finalSorted.length, operations + 2);
    for (let index = 1; index < finalSorted.length; index += 1) {
        assert.notEqual(finalSorted[index].label, finalSorted[index - 1].label, 'labels must remain unique');
    }
    assert.ok(relabelCount > 0, 'scenario must actually exhaust midpoint intervals and exercise relabeling');
    assert.ok(maxLocalBlockSize <= RELABEL_BLOCK, `local relabel block ${maxLocalBlockSize} exceeds RELABEL_BLOCK ${RELABEL_BLOCK}`);
    assert.ok(fullContainerRelabels > 0 && fullContainerRelabels <= 16, `expected explicit full-container exhaustion recovery, observed ${fullContainerRelabels}`);
    assert.ok(maxFullBlockSize > RELABEL_BLOCK, 'full-container recovery must be the only path allowed to exceed the local block bound');
    assert.ok(totalAssignments <= operations * 12, `expected bounded amortized assignments, observed ${totalAssignments} for ${operations} operations`);
});

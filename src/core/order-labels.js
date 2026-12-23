// Pure order-maintenance label math shared by the repository cache and the relabel persistence planner. No browser state lives here, so every rule is deterministic and directly testable.

/** Spacing used for initial import labels and append-after-last labels (2^20). */
export const LABEL_GAP = 1048576;

/** Largest positive integer that remains exactly representable in JavaScript/IndexedDB numbers. */
export const MAX_LABEL = Number.MAX_SAFE_INTEGER;

/** Default maximum number of existing records collected around a local relabel point. */
export const RELABEL_BLOCK = 64;

/**
 * Returns the deterministic import label for a zero-based position.
 * The multiplication is checked against MAX_SAFE_INTEGER so an oversized container fails explicitly instead of silently losing integer precision.
 */
export function initialLabel(index) {
    if (!Number.isSafeInteger(index) || index < 0) {
        throw new RangeError('initialLabel index must be a non-negative safe integer');
    }
    const label = LABEL_GAP * (index + 1);
    if (!Number.isSafeInteger(label) || label > MAX_LABEL) {
        throw new RangeError('initialLabel exceeds MAX_LABEL');
    }
    return label;
}

/**
 * Finds an integer label strictly between two neighboring labels.
 * Null sides represent the virtual boundaries 0 and MAX_LABEL; returning null requests local relabeling instead of returning a colliding or non-integer value.
 */
export function labelBetween(leftLabelOrNull, rightLabelOrNull) {
    const left = leftLabelOrNull ?? 0;
    const right = rightLabelOrNull ?? MAX_LABEL;
    if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
    if (left < 0 || right > MAX_LABEL || right <= left) return null;
    const gap = right - left;
    if (gap < 2) return null;
    return left + Math.floor(gap / 2);
}

/**
 * Appends after the current last label in a container.
 * Returns null when adding another LABEL_GAP would exceed the safe integer range, signaling the caller to relabel before inserting.
 */
export function labelAfterLast(lastLabelOrNull) {
    if (lastLabelOrNull === null || lastLabelOrNull === undefined) return LABEL_GAP;
    if (!Number.isSafeInteger(lastLabelOrNull) || lastLabelOrNull < 0) return null;
    const next = lastLabelOrNull + LABEL_GAP;
    if (next > MAX_LABEL || !Number.isSafeInteger(next)) return null;
    return next;
}

/**
 * Assigns evenly spaced labels to an ordered block bounded exclusively by lower and upper.
 * The caller invokes this only after confirming step >= 1; throwing on an impossible spacing prevents writing duplicate or non-positive labels during relabel maintenance.
 */
export function computeRelabelAssignments(blockIdsInOrder, lower, upper) {
    if (!Array.isArray(blockIdsInOrder)) {
        throw new TypeError('blockIdsInOrder must be an array');
    }
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || lower < 0 || upper > MAX_LABEL || upper <= lower) {
        throw new RangeError('relabel boundaries must be safe integers with 0 <= lower < upper <= MAX_LABEL');
    }
    const assignments = new Map();
    const count = blockIdsInOrder.length;
    if (count === 0) return assignments;
    const step = Math.floor((upper - lower) / (count + 1));
    if (step < 1) {
        throw new RangeError('relabel block does not fit between its boundaries');
    }
    for (let index = 0; index < count; index += 1) {
        const logicalId = blockIdsInOrder[index];
        if (assignments.has(logicalId)) {
            throw new TypeError(`Duplicate logicalId in relabel block: ${String(logicalId)}`);
        }
        const label = lower + (index + 1) * step;
        if (!Number.isSafeInteger(label) || label <= lower || label >= upper || label > MAX_LABEL) {
            throw new RangeError('computed relabel assignment falls outside its boundaries');
        }
        assignments.set(logicalId, label);
    }
    return assignments;
}

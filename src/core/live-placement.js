// Native live-tab placement resolver. It works only from the small set of live tabs (M) and logical group links, never from the N saved logical records, and implements left-live-anchor first, right-live-anchor fallback, and group-boundary placement.

const getTabId = tab => tab?.id ?? tab?.nativeTabId ?? tab?.tabId;
const getNativeGroupId = tab => {
    const value = tab?.groupId ?? tab?.nativeGroupId;
    return Number.isInteger(value) ? value : -1;
};

const getLiveLogicalId = (liveByNativeTabId, nativeTabId) => {
    if (!liveByNativeTabId) return null;
    const lookup = key => {
        if (liveByNativeTabId instanceof Map) return liveByNativeTabId.get(key);
        if (typeof liveByNativeTabId === 'object') return liveByNativeTabId[key];
        return undefined;
    };
    let value = lookup(nativeTabId);
    if (value === undefined) value = lookup(String(nativeTabId));
    if (value === undefined && liveByNativeTabId instanceof Map) {
        // Tolerate a string-keyed native map without assuming which key type the caller chose.
        for (const [key, candidate] of liveByNativeTabId) {
            if (String(key) === String(nativeTabId)) {
                value = candidate;
                break;
            }
        }
    }
    if (value == null) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object') return value.logicalId ?? value.logicalGroupId ?? null;
    return null;
};

const extractGroupId = value => {
    if (value == null) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object') return value.logicalGroupId ?? value.logicalId ?? null;
    return null;
};

const lookupLiveGroupLink = (liveGroupLinks, windowId, nativeGroupId) => {
    if (!liveGroupLinks) return null;
    const candidates = [
        `${windowId}:${nativeGroupId}`,
        JSON.stringify([windowId, nativeGroupId]),
        `${windowId}:${String(nativeGroupId)}`,
        nativeGroupId
    ];
    for (const key of candidates) {
        if (liveGroupLinks instanceof Map) {
            const value = liveGroupLinks.get(key);
            const id = extractGroupId(value);
            if (id) return id;
        } else if (typeof liveGroupLinks === 'object') {
            const value = liveGroupLinks[key];
            const id = extractGroupId(value);
            if (id) return id;
        }
    }
    if (liveGroupLinks instanceof Map) {
        // Support nested maps keyed first by windowId and then nativeGroupId.
        const inner = liveGroupLinks.get(windowId);
        if (inner instanceof Map || (inner && typeof inner === 'object' && !Array.isArray(inner))) {
            const value = inner instanceof Map ? inner.get(nativeGroupId) : inner[nativeGroupId];
            const id = extractGroupId(value);
            if (id) return id;
        }
        // Last-resort bounded scan over M links for composite array/object keys or object records.
        for (const [key, value] of liveGroupLinks) {
            if (Array.isArray(key) && key.length === 2 && Number(key[0]) === Number(windowId) && Number(key[1]) === Number(nativeGroupId)) {
                const id = extractGroupId(value);
                if (id) return id;
            }
            if (value && typeof value === 'object' && value.windowId === windowId && value.nativeGroupId === nativeGroupId) {
                const id = extractGroupId(value);
                if (id) return id;
            }
        }
    }
    return null;
};

const isInternalWindowTab = tab => {
    if (!tab || typeof tab !== 'object') return true;
    if (tab.internal === true || tab.isInternal === true || tab.internalTab === true || tab.ignored === true) return true;
    if (typeof tab.url === 'string') {
        // Extension-owned MRU/bridge/popup helper pages are never placement neighbors even when they have native tab IDs.
        if (/^chrome-extension:\/\/[^/]+\/(?:mru|bridge|popup)[^/]*\.html(?:[?#]|$)/i.test(tab.url)) return true;
    }
    return false;
};

/**
 * Resolves where a newly created or moved native live tab belongs in the logical tree.
 * Grouped targets only inspect live neighbors from the same native group inside the target logical group container.
 * Ungrouped targets anchor after a left live neighbor (or its top-level group boundary) and fall back to the right live neighbor before the group boundary; no eligible anchor yields explicit endOfContainer.
 */
export async function resolveNativePlacement({
    nativeTab,
    windowTabs = [],
    sessionId,
    getNode,
    getGroupNode,
    liveByNativeTabId,
    liveGroupLinks = new Map(),
    sessionRootContainerId = sessionId
} = {}) {
    if (!nativeTab || typeof nativeTab !== 'object') throw new TypeError('nativeTab must be an object');
    if (typeof getNode !== 'function') throw new TypeError('getNode must be a function');
    const targetId = getTabId(nativeTab);
    const targetWindowId = nativeTab.windowId;
    const targetGroupId = getNativeGroupId(nativeTab);
    const rawTabs = Array.isArray(windowTabs) ? windowTabs : [];
    let targetIndex = Number.isFinite(nativeTab.index)
        ? nativeTab.index
        : (Number.isFinite(nativeTab.lastKnownIndex) ? nativeTab.lastKnownIndex : null);
    if (targetIndex === null) {
        // If callers omit native indices, fall back to the target's position in the supplied window array.
        const targetPosition = rawTabs.findIndex(tab => String(getTabId(tab)) === String(targetId));
        targetIndex = targetPosition >= 0 ? targetPosition : -1;
    }

    const fetchGroupNode = async logicalId => {
        if (!logicalId) return null;
        let node = typeof getGroupNode === 'function' ? await getGroupNode(logicalId) : null;
        if (!node) node = await getNode(logicalId);
        return node ?? null;
    };

    const topLevelGroupNode = async groupId => {
        let node = await fetchGroupNode(groupId);
        const visited = new Set();
        while (node && node.kind === 'group' && node.containerId !== sessionRootContainerId) {
            if (visited.has(node.logicalId)) break;
            visited.add(node.logicalId);
            const parentId = node.containerId;
            if (!parentId || parentId === sessionId || parentId === sessionRootContainerId) break;
            const parent = await fetchGroupNode(parentId);
            if (!parent || parent.kind !== 'group') break;
            node = parent;
        }
        return node;
    };

    let targetContainerId = sessionRootContainerId;
    let groupedTarget = null;
    if (targetGroupId !== -1) {
        const mappedGroupId = lookupLiveGroupLink(liveGroupLinks, targetWindowId, targetGroupId);
        if (mappedGroupId) {
            targetContainerId = mappedGroupId;
            groupedTarget = { nativeGroupId: targetGroupId, logicalGroupId: mappedGroupId };
        }
    }

    const indexedTabs = rawTabs
        .map((tab, arrayIndex) => ({
            tab,
            arrayIndex,
            id: getTabId(tab),
            index: Number.isFinite(tab?.index)
                ? tab.index
                : (Number.isFinite(tab?.lastKnownIndex) ? tab.lastKnownIndex : arrayIndex)
        }))
        .filter(entry => entry.id !== undefined && entry.id !== null && String(entry.id) !== String(targetId))
        .filter(entry => !isInternalWindowTab(entry.tab))
        .filter(entry => {
            if (Number.isFinite(targetWindowId) && Number.isFinite(entry.tab?.windowId) && entry.tab.windowId !== targetWindowId) {
                return false;
            }
            return true;
        })
        .sort((left, right) => left.index - right.index || left.arrayIndex - right.arrayIndex);

    const resolveCandidateAnchor = async (candidateTab, candidateLogicalId, candidateNode) => {
        if (groupedTarget) {
            // A grouped native tab only anchors inside its own native group and target logical group container.
            if (getNativeGroupId(candidateTab) !== groupedTarget.nativeGroupId) return null;
            if (candidateNode.containerId !== targetContainerId) return null;
            return candidateNode.logicalId ?? candidateLogicalId;
        }
        if (candidateNode.containerId === sessionRootContainerId) {
            const candidateGroupId = getNativeGroupId(candidateTab);
            if (candidateGroupId !== -1) {
                const mappedGroupId = lookupLiveGroupLink(liveGroupLinks, candidateTab?.windowId ?? targetWindowId, candidateGroupId);
                if (mappedGroupId) {
                    const groupNode = await topLevelGroupNode(mappedGroupId);
                    if (groupNode) return groupNode.logicalId;
                }
            }
            return candidateNode.logicalId ?? candidateLogicalId;
        }
        // Candidate logical node lives inside a group container: anchor on the top-level group node in root, not inside the group.
        const groupNode = await topLevelGroupNode(candidateNode.containerId);
        return groupNode ? groupNode.logicalId : null;
    };

    const checkCandidate = async entry => {
        const candidateLogicalId = getLiveLogicalId(liveByNativeTabId, entry.id);
        if (!candidateLogicalId) return null;
        const candidateNode = await getNode(candidateLogicalId);
        if (!candidateNode) return null;
        if (candidateNode.sessionId && sessionId && candidateNode.sessionId !== sessionId) return null;
        const anchorLogicalId = await resolveCandidateAnchor(entry.tab, candidateLogicalId, candidateNode);
        if (!anchorLogicalId) return null;
        return anchorLogicalId;
    };

    const leftCandidates = indexedTabs.filter(entry => entry.index < targetIndex).sort((left, right) => right.index - left.index || right.arrayIndex - left.arrayIndex);
    for (const candidate of leftCandidates) {
        const anchorLogicalId = await checkCandidate(candidate);
        if (anchorLogicalId) {
            return { containerId: targetContainerId, anchorLogicalId, relation: 'after' };
        }
    }
    const rightCandidates = indexedTabs.filter(entry => entry.index > targetIndex).sort((left, right) => left.index - right.index || left.arrayIndex - right.arrayIndex);
    for (const candidate of rightCandidates) {
        const anchorLogicalId = await checkCandidate(candidate);
        if (anchorLogicalId) {
            return { containerId: targetContainerId, anchorLogicalId, relation: 'before' };
        }
    }
    return { containerId: targetContainerId, anchorLogicalId: null, relation: 'after', endOfContainer: true };
}

export default resolveNativePlacement;

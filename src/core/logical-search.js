// Bounded, cancellable logical-node search for the sidebar SEARCH_LOGICAL_NODES runtime message.
//
// The search never loads a session or container into one unbounded array. It walks the session's
// logical containers (the session root plus nested group containers) with bounded getContainerPage
// calls, yields to the event loop between scan pages, and resumes from an opaque JSON cursor. The
// cursor only stores the traversal stack of { containerId, afterLabel } frames, so its size is
// bounded by group nesting depth rather than by N logical items.
//
// Pinned response decoration: every returned match is a shallow copy carrying `liveTabIds: number[]`
// computed from repository.liveByLogicalId (the O(1) small live map), matching the decoration Lane
// B1 also applies to GET_CONTAINER_PAGE and GET_LOGICAL_ITEMS responses. Callers can therefore apply
// the same row rendering for search results and paged rows.

const CURSOR_VERSION = 1;
const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_LIMIT = 200;
// Storage scan page size is bounded independently of the requested match page size so small match
// limits do not turn into many tiny IndexedDB transactions when most nodes do not match.
const SCAN_PAGE_SIZE = 100;

/** Parses the sidebar's quoted/whitespace search grammar into normalized OR terms. */
export function parseLogicalSearchQuery(query) {
    if (typeof query !== 'string' || query.length === 0) return [];
    const terms = [];
    const regex = /"([^"]+)"|(\S+)/g;
    let match;
    while ((match = regex.exec(query)) !== null) {
        const raw = match[1] ?? match[2];
        const normalized = normalizeSearchText(raw);
        if (normalized.length > 0) terms.push(normalized);
    }
    return terms;
}

/** NFKC + lowercase normalization keeps matching consistent across composed/decomposed Unicode text. */
export function normalizeSearchText(value) {
    return String(value ?? '').normalize('NFKC').toLowerCase();
}

/**
 * Returns the display text searched for one NodeRecord. Group records carry `name` and never
 * `title` (contract Section 8.2), while tab records carry `title`; URLs are searched for tabs only.
 */
export function logicalNodeSearchTexts(node) {
    const title = node?.kind === 'group' ? node.name : node?.title;
    const url = node?.kind === 'group' ? '' : (node?.url ?? '');
    return { title: normalizeSearchText(title), url: normalizeSearchText(url) };
}

/** True when any query term appears in the node title (or group name) or tab URL, matching existing sidebar OR search semantics. */
export function matchesLogicalSearchNode(node, terms) {
    if (!node || !Array.isArray(terms) || terms.length === 0) return false;
    const { title, url } = logicalNodeSearchTexts(node);
    for (const term of terms) {
        if (title.includes(term) || url.includes(term)) return true;
    }
    return false;
}

const encodeCursor = (sessionId, stack) => JSON.stringify({ v: CURSOR_VERSION, sessionId, stack });

/**
 * Validates and decodes an opaque cursor for one session. Malformed cursors throw TypeError so a
 * corrupted client value cannot make the background silently restart a search from the beginning.
 */
const decodeCursor = (rawCursor, sessionId) => {
    if (rawCursor === null || rawCursor === undefined) return null;
    if (typeof rawCursor !== 'string' || rawCursor.length === 0) {
        throw new TypeError('search cursor must be null or a non-empty opaque string');
    }
    let parsed;
    try {
        parsed = JSON.parse(rawCursor);
    } catch {
        throw new TypeError('Invalid logical search cursor');
    }
    if (!parsed || typeof parsed !== 'object' || parsed.v !== CURSOR_VERSION) {
        throw new TypeError('Unsupported logical search cursor');
    }
    if (parsed.sessionId !== sessionId) throw new TypeError('Logical search cursor belongs to another session');
    if (!Array.isArray(parsed.stack) || parsed.stack.length === 0) throw new TypeError('Logical search cursor has no container stack');
    const stack = parsed.stack.map(frame => {
        if (!frame || typeof frame !== 'object') throw new TypeError('Invalid logical search cursor frame');
        if (typeof frame.containerId !== 'string' || frame.containerId.length === 0) {
            throw new TypeError('Logical search cursor frame requires containerId');
        }
        const afterLabel = frame.afterLabel ?? null;
        if (afterLabel !== null && (!Number.isSafeInteger(afterLabel) || afterLabel < 0)) {
            throw new TypeError('Logical search cursor frame requires a non-negative safe-integer afterLabel');
        }
        return { containerId: frame.containerId, afterLabel };
    });
    return stack;
};

export class LogicalSearch {
    /**
     * @param {object} options
     * @param {object} options.repository LogicalRepository-compatible domain query interface.
     * @param {number} [options.yieldEveryPages=4] Number of storage scan pages between event-loop yields.
     * @param {() => Promise<void>} [options.yieldToEventLoop] Injectable yield hook for deterministic tests.
     */
    constructor({
        repository,
        yieldEveryPages = 4,
        yieldToEventLoop = () => new Promise(resolve => setTimeout(resolve, 0))
    } = {}) {
        if (!repository || typeof repository.getContainerPage !== 'function') {
            throw new TypeError('LogicalSearch requires a LogicalRepository-compatible repository with getContainerPage');
        }
        this.repository = repository;
        this.yieldEveryPages = Number.isSafeInteger(yieldEveryPages) && yieldEveryPages > 0 ? yieldEveryPages : 4;
        this.yieldToEventLoop = typeof yieldToEventLoop === 'function' ? yieldToEventLoop : () => Promise.resolve();
    }

    /**
     * Executes one bounded SEARCH_LOGICAL_NODES page.
     * @param {{ sessionId: string, query: string, containerId?: string|null, liveOnly?: boolean, cursor?: string|null, limit?: number, searchToken?: any }} request
     * @returns {Promise<{ matches: object[], nextCursor: string|null, searchToken: any }>}
     */
    async search(request = {}) {
        if (!request || typeof request !== 'object') throw new TypeError('SEARCH_LOGICAL_NODES requires a request object');
        const { sessionId, query } = request;
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
        if (typeof query !== 'string') throw new TypeError('query must be a string');
        const requestedContainerId = request.containerId ?? null;
        if (requestedContainerId !== null && (typeof requestedContainerId !== 'string' || requestedContainerId.length === 0)) {
            throw new TypeError('containerId must be null or a non-empty string');
        }
        const requestedLimit = request.limit === undefined || request.limit === null ? DEFAULT_SEARCH_LIMIT : request.limit;
        if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
            throw new RangeError('limit must be a positive safe integer');
        }
        const limit = Math.min(requestedLimit, MAX_SEARCH_LIMIT);
        const liveOnly = request.liveOnly === true;
        const terms = parseLogicalSearchQuery(query);
        const searchToken = request.searchToken ?? null;
        if (terms.length === 0) {
            return { matches: [], nextCursor: null, searchToken };
        }

        const decodedStack = decodeCursor(request.cursor ?? null, sessionId);
        const stack = decodedStack
            ? decodedStack.map(frame => ({ ...frame }))
            : [{ containerId: requestedContainerId ?? sessionId, afterLabel: null }];
        // A caller may change containerId between cursor pages; rejecting that mismatch prevents
        // silently mixing slices of two different containers under one cursor.
        if (decodedStack && requestedContainerId !== null && stack[0].containerId !== requestedContainerId) {
            throw new TypeError('Logical search cursor does not match the requested containerId');
        }
        // Ownership check: both an explicit containerId and every cursor traversal frame must resolve to
        // this session's root container or a group container belonging to the same session. Validate before
        // any page scan so foreign-session traversal attempts do no storage work.
        if (requestedContainerId !== null) {
            await this.#assertContainerBelongsToSession(sessionId, requestedContainerId, 'containerId');
        }
        if (decodedStack) {
            const checked = new Set();
            for (const frame of decodedStack) {
                if (checked.has(frame.containerId)) continue;
                checked.add(frame.containerId);
                await this.#assertContainerBelongsToSession(sessionId, frame.containerId, 'Logical search cursor container');
            }
        }

        // liveOnly membership uses the repository's O(M) live map when available; otherwise the
        // small liveLinks table is read once through the session-scoped repository query.
        let fallbackLiveIds = null;
        if (liveOnly && !this.repository.liveByLogicalId) {
            if (typeof this.repository.getLiveLogicalIdsForSession === 'function') {
                fallbackLiveIds = await this.repository.getLiveLogicalIdsForSession(sessionId);
            } else {
                fallbackLiveIds = new Set();
            }
        }

        const matches = [];
        let pagesScanned = 0;
        while (stack.length > 0 && matches.length < limit) {
            const frame = stack[stack.length - 1];
            const page = await this.repository.getContainerPage(frame.containerId, {
                afterLabel: frame.afterLabel,
                limit: SCAN_PAGE_SIZE
            });
            pagesScanned += 1;
            if (pagesScanned % this.yieldEveryPages === 0) await this.yieldToEventLoop();
            const items = Array.isArray(page?.items) ? page.items : [];
            if (items.length === 0) {
                stack.pop();
                continue;
            }
            let stoppedAtLimit = false;
            for (const item of items) {
                if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.label)) continue;
                // Consume the node before any limit check so resuming after the cursor never re-scans it.
                frame.afterLabel = item.label;
                const liveTabIds = await this.#liveTabIdsFor(item.logicalId);
                const isLive = liveTabIds.length > 0 || (fallbackLiveIds ? fallbackLiveIds.has(item.logicalId) : false);
                const shouldMatch = matchesLogicalSearchNode(item, terms) && (!liveOnly || isLive);
                if (shouldMatch) {
                    matches.push({ ...item, liveTabIds });
                    if (matches.length >= limit) stoppedAtLimit = true;
                }
                if (item.kind === 'group') {
                    // Depth-first logical order: group children are visited immediately after the group
                    // row, exactly like the sidebar's rendered hierarchy. The child frame is pushed even
                    // when the group row itself filled the match page, so the next page cannot skip the
                    // group's children after the parent frame has consumed the group node.
                    stack.push({ containerId: item.logicalId, afterLabel: null });
                    // Continue after the break to scan the newly pushed child container.
                    break;
                }
                if (stoppedAtLimit) break;
            }
            if (stoppedAtLimit) break;
            // If the page contained only tabs and was processed to completion (no group pushed a child
            // frame), advance/pop based on the page's lookahead flag. When a group pushed a frame the
            // loop continues at the child container while the parent frame keeps its consumed label.
            const currentTop = stack[stack.length - 1];
            if (currentTop === frame && page.hasMoreAfter === false) stack.pop();
            // Pages shorter than the scan page size still rely on hasMoreAfter from the repository;
            // tests and mocks that omit the flag with a shorter page terminate naturally.
            if (currentTop === frame && items.length < SCAN_PAGE_SIZE && page.hasMoreAfter !== true) {
                if (stack[stack.length - 1] === frame) stack.pop();
            }
        }

        const nextCursor = stack.length > 0 ? encodeCursor(sessionId, stack) : null;
        return { matches, nextCursor, searchToken };
    }

    /**
     * Resolves that containerId either is this session's root (containerId === sessionId) or names a group
     * node belonging to sessionId. A single getNode read per unique container keeps cursor validation
     * bounded by nesting depth rather than item count.
     */
    async #assertContainerBelongsToSession(sessionId, containerId, label) {
        if (containerId === sessionId) return;
        if (typeof this.repository.getNode !== 'function') {
            throw new TypeError(`${label} ownership cannot be verified without repository.getNode`);
        }
        let node = null;
        try {
            node = await this.repository.getNode(containerId);
        } catch {
            node = null;
        }
        if (!node || node.kind !== 'group' || node.sessionId !== sessionId) {
            throw new TypeError(`${label} does not belong to session ${sessionId}`);
        }
    }

    /**
     * Resolves the live native tab IDs for one candidate node from the O(1) read-only live view.
     * Only if an injected repository lacks that view does it fall back to a single-row liveLinks query.
     */
    async #liveTabIdsFor(logicalId) {
        const view = this.repository.liveByLogicalId;
        if (view && typeof view.get === 'function') {
            const liveSet = view.get(logicalId);
            if (!liveSet) return [];
            return [...liveSet].filter(id => Number.isInteger(id));
        }
        if (typeof this.repository.getLiveLinksForLogical === 'function') {
            try {
                const links = await this.repository.getLiveLinksForLogical(logicalId);
                return Array.isArray(links) ? links.map(link => link.nativeTabId).filter(id => Number.isInteger(id)) : [];
            } catch {
                return [];
            }
        }
        return [];
    }
}

export default LogicalSearch;

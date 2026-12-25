import { MruSearch } from './search.js';

export class MruService {
    constructor({ recencyStore, recoveryStore }) {
        this.recencyStore = recencyStore;
        this.recoveryStore = recoveryStore;
        this.catalog = new Map();
        this.lastViewedLogicalId = null;
    }

    setCatalog(tabs) {
        // Group nodes are structural containers, never switchable tabs; filter defensively even though the adapter already excludes them.
        this.catalog = new Map(tabs.filter(tab => tab && tab.logicalId && tab.kind !== 'group').map(tab => [tab.logicalId, {
            ...tab, searchTitle: MruSearch.normalize(tab.title), searchUrl: MruSearch.normalize(tab.url)
        }]));
    }

    upsertCatalogTab(tab) {
        if (!tab || !tab.logicalId || tab.kind === 'group') return;
        this.catalog.set(tab.logicalId, {
            ...tab, searchTitle: MruSearch.normalize(tab.title), searchUrl: MruSearch.normalize(tab.url)
        });
    }

    async observeView({ logicalId, isFocused, isIncognito = false }) {
        if (!isFocused || isIncognito || !this.catalog.has(logicalId) || this.lastViewedLogicalId === logicalId) return;
        await this.recencyStore.touch(logicalId);
        this.lastViewedLogicalId = logicalId;
    }

    matchCandidate(item, { sourceSessionId, liveOnly, allSessions, excludeLogicalId, terms }) {
        if (item.private || (!allSessions && item.sessionId !== sourceSessionId) || (!item.deleted && item.logicalId === excludeLogicalId) || (liveOnly && !item.liveTabIds?.length)) return null;
        return MruSearch.match(terms, item);
    }

    async query({ sourceSessionId, liveOnly = false, allSessions = false, query = '', currentLogicalId = null, currentBookmarkId = null, excludeLogicalId = null, excludeBookmarkId = null, offset = 0, limit = 50 } = {}) {
        // Accept legacy bookmark-named context fields for one release at the service boundary only; every internal lookup uses logicalId.
        const currentId = currentLogicalId ?? currentBookmarkId ?? null;
        const excludeId = excludeLogicalId ?? excludeBookmarkId ?? null;
        await this.recencyStore.ready();
        const visits = this.recencyStore.entries().map(visit => {
            const tab = this.catalog.get(visit.logicalId);
            return tab ? { ...tab, ...visit, key: `tab:${tab.logicalId}`, deleted: false } : null;
        }).filter(Boolean);
        const deleted = liveOnly ? [] : (await this.recoveryStore.list()).map(record => ({
            ...record, key: `deleted:${record.recoveryId}`, sessionId: record.sourceSessionId, liveTabIds: [], deleted: true
        })).sort((a, b) => b.lastViewedAt - a.lastViewedAt || b.ordinal - a.ordinal);

        // The surviving list is already MRU ordered; only the independently bounded recovery list needs sorting. Merge in linear time, keeping surviving tabs first on equal timestamps.
        const buckets = Array.from({ length: 7 }, () => []);
        const terms = MruSearch.prepare(query);
        const filters = { sourceSessionId, liveOnly, allSessions, excludeLogicalId: excludeId, terms };
        const candidate = this.catalog.get(currentId);
        // Showing an active source tab does not manufacture a visit, even if the worker has not recorded its activation yet.
        let current = candidate ? { ...candidate, key: `tab:${candidate.logicalId}`, deleted: false } : null;
        let i = 0, j = 0;
        while (i < visits.length || j < deleted.length) {
            const item = i < visits.length && (j >= deleted.length || visits[i].lastViewedAt >= deleted[j].lastViewedAt) ? visits[i++] : deleted[j++];
            // Retain any existing visit metadata, but never emit current twice or let relevance place it below an older match.
            if (!item.deleted && item.logicalId === currentId) { current = item; continue; }
            const tier = this.matchCandidate(item, filters);
            if (tier !== null) buckets[tier].push(item);
        }
        const matches = buckets.flat();
        // Build current-first order directly without unshift() shifting O(H) entries, then page only the bounded window.
        const includeCurrent = Boolean(current && this.matchCandidate(current, filters) !== null);
        const total = matches.length + (includeCurrent ? 1 : 0);
        const rawStart = Math.max(0, Number(offset) || 0);
        const rawCount = Math.min(100, Math.max(1, Number(limit) || 50));
        // Match Array.prototype.slice's integer conversion exactly so fractional or oversized bounds keep identical paging.
        const first = Math.min(total, Math.trunc(rawStart));
        const end = Math.min(total, Math.max(0, Math.trunc(rawStart + rawCount)));
        const items = [];
        for (let index = first; index < end; index += 1) {
            if (includeCurrent) items.push(index === 0 ? current : matches[index - 1]);
            else items.push(matches[index]);
        }
        return { items, total };
    }
}

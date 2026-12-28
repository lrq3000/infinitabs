import { RecencyStore, RecoveryStore } from './store.js';
import { MruChromeAdapter } from './chrome-adapter.js';

const RESOLVER_BATCH_SIZE = 100;

// Legacy visit keys are bookmark-keyed; only the shadowLinks index maps them to logical identities, never chrome.bookmarks.
export function createShadowLinkBookmarkResolver({ repository = null, shadowStore = null, store = null, chunkSize = RESOLVER_BATCH_SIZE } = {}) {
    const backingStore = shadowStore || store || repository?.store || repository?.shadowStore || null;
    return async function resolveBookmarkIdsToLogicalIds(bookmarkIds) {
        const result = new Map();
        if (!Array.isArray(bookmarkIds) || bookmarkIds.length === 0) return result;
        if (!backingStore || typeof backingStore.read !== 'function') {
            for (const bookmarkId of bookmarkIds) result.set(bookmarkId, null);
            return result;
        }
        const unique = [];
        const seen = new Set();
        for (const bookmarkId of bookmarkIds) {
            const identity = `${typeof bookmarkId}:${String(bookmarkId)}`;
            if (seen.has(identity)) continue;
            seen.add(identity);
            unique.push(bookmarkId);
        }
        const batchSize = Number.isSafeInteger(chunkSize) && chunkSize > 0 ? chunkSize : RESOLVER_BATCH_SIZE;
        for (let offset = 0; offset < unique.length; offset += batchSize) {
            const batch = unique.slice(offset, offset + batchSize);
            await Promise.all(batch.map(async bookmarkId => {
                let logicalId = null;
                const candidates = [bookmarkId, String(bookmarkId)];
                if (typeof bookmarkId === 'string' && /^\d+$/.test(bookmarkId) && Number.isSafeInteger(Number(bookmarkId))) candidates.push(Number(bookmarkId));
                const tried = new Set();
                for (const candidate of candidates) {
                    const identity = `${typeof candidate}:${String(candidate)}`;
                    if (tried.has(identity)) continue;
                    tried.add(identity);
                    let link = null;
                    try { link = await backingStore.read('shadowLinks', candidate); }
                    catch (error) { throw new Error(`shadowLinks lookup failed for bookmark ${String(bookmarkId)}: ${error?.message || error}`); }
                    const record = Array.isArray(link) ? link[0] : link;
                    if (record) {
                        if (typeof record.logicalId === 'string' && record.logicalId.length > 0) logicalId = record.logicalId;
                        break;
                    }
                }
                result.set(bookmarkId, logicalId);
                if (typeof bookmarkId !== 'string') result.set(String(bookmarkId), logicalId);
            }));
        }
        return result;
    };
}

/**
 * Binding factory consumed by Lane B1's background runtime. Returns the real adapter instance directly: it exposes
 * every existing MRU message/lifecycle method plus observeLogicalVisit/onTabVisited, captureLogicalDeletion,
 * refreshWorkingSetCatalog and the wiring helpers, so it can also be passed as LiveTabSync's mru hook.
 */
export function createMruChromeAdapter({
    chrome,
    repository,
    liveSync = null,
    sessionService = null,
    windowToSessionRef = null,
    getWindowSessionId = null,
    logger = console,
    clock = Date.now,
    storage = null,
    recencyStore = null,
    recoveryStore = null,
    resolveBookmarkIdsToLogicalIds = null,
    resolveLogicalIdsForBookmarkIds = null,
    deferUnmappedLegacyVisits = false,
    ...optionalCallbacks
} = {}) {
    if (!chrome) throw new TypeError('createMruChromeAdapter requires chrome');
    if (!repository) throw new TypeError('createMruChromeAdapter requires repository');
    const localStore = storage || chrome.storage?.local;
    const resolver = resolveBookmarkIdsToLogicalIds || resolveLogicalIdsForBookmarkIds || createShadowLinkBookmarkResolver({ repository });
    const recency = recencyStore || new RecencyStore({
        storage: localStore,
        clock,
        resolveBookmarkIdsToLogicalIds: resolver,
        logger,
        deferUnmappedLegacyVisits
    });
    const recovery = recoveryStore || new RecoveryStore({ storage: localStore, clock });
    return new MruChromeAdapter({
        chrome,
        repository,
        liveSync,
        sessionService,
        windowToSessionRef,
        getWindowSessionId,
        logger,
        clock,
        storage: localStore,
        recencyStore: recency,
        recoveryStore: recovery,
        ...optionalCallbacks
    });
}

// Convenience helper for pure MRU deletion capture consumers that already hold a recovery store and want the same receipt semantics.
export async function captureLogicalDeletionWithStore({ recoveryStore, recencyStore = null, nodesOrSnapshots, consent = null, clock = Date.now }) {
    if (!recoveryStore) throw new TypeError('captureLogicalDeletionWithStore requires recoveryStore');
    const receipt = consent ?? recoveryStore.consentAtReceipt();
    const snapshots = Array.isArray(nodesOrSnapshots) ? nodesOrSnapshots : [nodesOrSnapshots];
    // Apply the same consent/epoch short-circuit as the adapter: disabled or stale consent returns before any recency work.
    const resolvedConsent = await recoveryStore.authorizeCapture(receipt);
    if (!resolvedConsent) return;
    if (recencyStore?.ready) await recencyStore.ready();
    if (!recoveryStore.permits(resolvedConsent)) return;
    for (const snapshot of snapshots) {
        if (!recoveryStore.permits(resolvedConsent)) return;
        if (!snapshot || typeof snapshot !== 'object' || snapshot.kind === 'group') continue;
        if (typeof snapshot.url !== 'string' || snapshot.url.length === 0) continue;
        const logicalId = typeof snapshot.logicalId === 'string' && snapshot.logicalId.length ? snapshot.logicalId : null;
        const visitLastViewedAt = typeof recencyStore?.lastViewedAt === 'function' ? recencyStore.lastViewedAt(logicalId) : null;
        await recoveryStore.capture({
            title: snapshot.title ?? snapshot.name ?? '',
            url: snapshot.url,
            sourceSessionId: snapshot.sourceSessionId ?? snapshot.sessionId ?? null,
            lastViewedAt: snapshot.lastViewedAt ?? visitLastViewedAt ?? clock(),
            logicalId
        }, resolvedConsent);
    }
}

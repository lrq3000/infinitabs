// Recency is supplementary metadata, never an alternative bookmark/session layout.
const PREFIX = 'mru.v1.';
const VISIT = `${PREFIX}visit.`;
const RECOVERY = `${PREFIX}deleted.`;
const ENABLED = `${PREFIX}recoveryEnabled`;
// Legacy bookmark-keyed visits are resolved through shadowLinks in bounded groups so a large legacy store never opens one unbounded transaction.
const LEGACY_MIGRATION_BATCH_SIZE = 100;

class StorageQueue {
    constructor(storage) { this.storage = storage; this.tail = Promise.resolve(); }
    enqueue(operation) {
        const result = this.tail.then(operation);
        // A quota/transient failure must reach its caller without disabling later writes.
        this.tail = result.catch(() => {});
        return result;
    }
}

export class RecencyStore extends StorageQueue {
    constructor({ storage, clock = Date.now, resolveBookmarkIdsToLogicalIds = null, resolveLogicalIdsForBookmarkIds = null, logger = console, deferUnmappedLegacyVisits = false }) {
        super(storage);
        this.clock = clock;
        this.logger = logger;
        // Accept both names used across the Wave 3 handoff and wiring contract; either resolver receives raw bookmark IDs (numbers or strings) and returns a Map/object of logicalId values.
        this.resolveBookmarkIdsToLogicalIds = resolveBookmarkIdsToLogicalIds || resolveLogicalIdsForBookmarkIds || null;
        // Production hydrates while legacy bookmark migration may still be writing shadowLinks in the background; deferring keeps those legacy keys until migration settles instead of dropping them permanently.
        this.deferUnmappedLegacyVisits = Boolean(deferUnmappedLegacyVisits);
        this.pendingLegacyVisits = new Map();
        this.lastLegacyTransientFailures = 0;
        this.visits = new Map();
        this.sequence = 0;
        this.migration = { migrated: 0, merged: 0, dropped: 0 };
        this.loading = this.hydrate();
    }

    async hydrate() {
        const values = await this.storage.get(null);
        const entries = Object.entries(values || {});
        const visits = new Map();
        const legacyEntries = [];
        let sequence = 0;
        // New records are self-describing: key and value.logicalId must agree and both clock fields must be finite.
        for (const [key, value] of entries) {
            if (!key.startsWith(VISIT) || !value) continue;
            if (value.logicalId !== undefined && key === VISIT + value.logicalId && Number.isFinite(value.lastViewedAt) && Number.isFinite(value.sequence)) {
                visits.set(String(value.logicalId), { logicalId: String(value.logicalId), lastViewedAt: value.lastViewedAt, sequence: value.sequence });
                sequence = Math.max(sequence, value.sequence);
            } else if (value.logicalId === undefined && value.bookmarkId !== undefined && key === VISIT + value.bookmarkId && Number.isFinite(value.lastViewedAt) && Number.isFinite(value.sequence)) {
                legacyEntries.push({ key, bookmarkId: value.bookmarkId, lastViewedAt: value.lastViewedAt, sequence: value.sequence });
                sequence = Math.max(sequence, value.sequence);
            }
        }
        if (legacyEntries.length) {
            await this.migrateLegacyVisits(legacyEntries, visits);
        }
        // Entries() relies on insertion order: store oldest first, then touch() reinserts at the end for newest-first reversal.
        const sorted = [...visits.values()].sort((left, right) => left.sequence - right.sequence);
        for (const record of sorted) this.visits.set(record.logicalId, record);
        this.sequence = Math.max(this.sequence, sequence);
    }

    async #resolveLegacy(bookmarkIds) {
        const resolver = this.resolveBookmarkIdsToLogicalIds;
        if (typeof resolver !== 'function') return new Map();
        const resolved = await resolver(bookmarkIds);
        if (resolved instanceof Map) return resolved;
        if (resolved && typeof resolved === 'object') return new Map(Object.entries(resolved));
        return new Map();
    }

    #lookupResolved(resolved, bookmarkId) {
        if (!resolved || typeof resolved.get !== 'function') return null;
        const candidates = [bookmarkId];
        if (typeof bookmarkId !== 'boolean' && bookmarkId !== null && bookmarkId !== undefined) {
            const asString = String(bookmarkId);
            if (!candidates.includes(asString)) candidates.push(asString);
            const asNumber = Number(asString);
            if (asString.trim().length > 0 && Number.isFinite(asNumber) && !candidates.includes(asNumber)) candidates.push(asNumber);
        }
        for (const candidate of candidates) {
            const value = resolved.get(candidate);
            if (typeof value === 'string' && value.length > 0) return value;
        }
        return null;
    }

    /**
     * One-time conversion from legacy mru.v1.visit.<bookmarkId> records to mru.v1.visit.<logicalId>.
     * New keys are written before their corresponding legacy keys are removed so a crash between both steps
     * is retried and merged on the next hydration instead of losing either form. With deferUnmappedLegacyVisits
     * production retains unresolved legacy rows in pendingLegacyVisits until background bookmark migration has written
     * shadowLinks (then resolvePendingLegacyVisits resolves them and finalizePendingLegacyVisits drops leftovers). The
     * default keeps the original drop-with-warning behavior for standalone stores and completed profiles.
     */
    async migrateLegacyVisits(legacyEntries, visits, { retainUnmapped = this.deferUnmappedLegacyVisits, pendingStore = this.pendingLegacyVisits } = {}) {
        const mappedByLogicalId = new Map();
        const oldKeysByLogicalId = new Map();
        const unmappedKeys = [];
        this.lastLegacyTransientFailures = 0;
        for (let offset = 0; offset < legacyEntries.length; offset += LEGACY_MIGRATION_BATCH_SIZE) {
            const batch = legacyEntries.slice(offset, offset + LEGACY_MIGRATION_BATCH_SIZE);
            let resolved;
            try {
                resolved = await this.#resolveLegacy(batch.map(entry => entry.bookmarkId));
            } catch (error) {
                // A transient repository failure must not destroy legacy evidence; keep those keys untouched for the next start.
                this.logger?.warn?.('InfiniTabs MRU: legacy visit migration deferred:', error?.message || error);
                this.lastLegacyTransientFailures += batch.length;
                if (retainUnmapped) {
                    for (const entry of batch) pendingStore?.set(entry.key, entry);
                }
                continue;
            }
            for (const entry of batch) {
                const logicalId = this.#lookupResolved(resolved, entry.bookmarkId);
                if (!logicalId) {
                    if (retainUnmapped) {
                        // Keep unresolved legacy visits in memory and storage until background migration creates or settles shadowLinks.
                        pendingStore?.set(entry.key, entry);
                    } else {
                        unmappedKeys.push(entry.key);
                        this.migration.dropped += 1;
                    }
                    continue;
                }
                if (!oldKeysByLogicalId.has(logicalId)) oldKeysByLogicalId.set(logicalId, []);
                oldKeysByLogicalId.get(logicalId).push(entry.key);
                const candidate = { logicalId, lastViewedAt: entry.lastViewedAt, sequence: entry.sequence };
                const previous = mappedByLogicalId.get(logicalId);
                if (!previous) {
                    mappedByLogicalId.set(logicalId, candidate);
                } else {
                    this.migration.merged += 1;
                    const newer = candidate.lastViewedAt > previous.lastViewedAt || (candidate.lastViewedAt === previous.lastViewedAt && candidate.sequence > previous.sequence) ? candidate : previous;
                    mappedByLogicalId.set(logicalId, newer);
                }
            }
        }
        if (unmappedKeys.length) {
            for (let offset = 0; offset < unmappedKeys.length; offset += LEGACY_MIGRATION_BATCH_SIZE) {
                await this.enqueue(() => this.storage.remove(unmappedKeys.slice(offset, offset + LEGACY_MIGRATION_BATCH_SIZE)));
            }
            this.logger?.warn?.(`InfiniTabs MRU: dropped ${unmappedKeys.length} legacy bookmark-keyed visit(s) with no shadowLinks mapping`);
        }
        const logicalIds = [...mappedByLogicalId.keys()];
        for (let offset = 0; offset < logicalIds.length; offset += LEGACY_MIGRATION_BATCH_SIZE) {
            const batchIds = logicalIds.slice(offset, offset + LEGACY_MIGRATION_BATCH_SIZE);
            const writes = {};
            const removals = [];
            for (const logicalId of batchIds) {
                const migrated = mappedByLogicalId.get(logicalId);
                const existing = visits.get(logicalId);
                let chosen = migrated;
                if (existing) {
                    const migratedIsNewer = migrated.lastViewedAt > existing.lastViewedAt || (migrated.lastViewedAt === existing.lastViewedAt && migrated.sequence > existing.sequence);
                    chosen = migratedIsNewer ? migrated : existing;
                    this.migration.merged += 1;
                    // If the new key already exists with newer metadata, only the legacy key is removed; otherwise the merged winner replaces the new key.
                    if (migratedIsNewer) writes[VISIT + logicalId] = chosen;
                } else {
                    writes[VISIT + logicalId] = chosen;
                }
                visits.set(logicalId, chosen);
                removals.push(...(oldKeysByLogicalId.get(logicalId) || []));
                for (const oldKey of oldKeysByLogicalId.get(logicalId) || []) pendingStore?.delete(oldKey);
                this.migration.migrated += 1;
            }
            await this.enqueue(async () => {
                if (Object.keys(writes).length) await this.storage.set(writes);
                if (removals.length) await this.storage.remove(removals);
            });
        }
    }

    /**
     * Re-resolves retained legacy visit keys once background migration has written shadowLinks. Resolved entries merge
     * into visits (ordered by their original recency sequence); still-unmapped entries remain pending for finalization.
     */
    async resolvePendingLegacyVisits() {
        await this.ready();
        if (this.pendingLegacyVisits.size === 0) return { resolved: 0, pending: 0, transientFailures: 0 };
        const entries = [...this.pendingLegacyVisits.values()];
        this.pendingLegacyVisits.clear();
        const migratedBefore = this.migration.migrated;
        await this.migrateLegacyVisits(entries, this.visits, { retainUnmapped: true, pendingStore: this.pendingLegacyVisits });
        if (this.migration.migrated > migratedBefore) {
            const sorted = [...this.visits.values()].sort((left, right) => left.sequence - right.sequence);
            this.visits.clear();
            for (const record of sorted) this.visits.set(record.logicalId, record);
            this.sequence = Math.max(this.sequence, ...sorted.map(record => record.sequence ?? 0));
        }
        return {
            resolved: this.migration.migrated - migratedBefore,
            pending: this.pendingLegacyVisits.size,
            transientFailures: this.lastLegacyTransientFailures
        };
    }

    /**
     * Settles retained legacy visits once migration is complete (or known unnecessary). dropUnmapped=true removes
     * legacy keys that still have no shadowLinks mapping, matching completed/fresh profile storage bounds without any
     * chrome.bookmarks calls.
     */
    async finalizePendingLegacyVisits({ dropUnmapped = true } = {}) {
        await this.ready();
        if (!dropUnmapped || this.pendingLegacyVisits.size === 0) {
            return { dropped: 0, pending: this.pendingLegacyVisits.size };
        }
        const keys = [...this.pendingLegacyVisits.keys()];
        this.pendingLegacyVisits.clear();
        for (let offset = 0; offset < keys.length; offset += LEGACY_MIGRATION_BATCH_SIZE) {
            await this.enqueue(() => this.storage.remove(keys.slice(offset, offset + LEGACY_MIGRATION_BATCH_SIZE)));
        }
        this.migration.dropped += keys.length;
        this.logger?.warn?.(`InfiniTabs MRU: dropped ${keys.length} legacy bookmark-keyed visit(s) with no shadowLinks mapping`);
        return { dropped: keys.length, pending: 0 };
    }

    ready() { return this.loading; }
    entries() { return [...this.visits.values()].reverse(); }

    /**
     * O(1) lookup of one recorded visit for a logical identity, used by deletion recovery without reversing or copying
     * the full recency history. Callers await ready() before reading so hydration and legacy migration are complete.
     */
    visitFor(logicalId) {
        if (typeof logicalId !== 'string' || logicalId.length === 0) return null;
        return this.visits.get(logicalId) ?? null;
    }

    /** O(1) timestamp fallback for recovery snapshots that omit lastViewedAt; null means no recorded visit. */
    lastViewedAt(logicalId) {
        return this.visitFor(logicalId)?.lastViewedAt ?? null;
    }

    async touch(logicalId) {
        await this.ready();
        const id = String(logicalId);
        const record = { logicalId: id, lastViewedAt: this.clock(), sequence: ++this.sequence };
        this.visits.delete(id);
        this.visits.set(id, record);
        await this.enqueue(async () => {
            // Forget/revisit can supersede a queued touch. Object identity is a bounded generation token: no permanent tombstones accumulate for deleted tabs.
            if (this.visits.get(id) === record) await this.storage.set({ [VISIT + id]: record });
        });
        return record;
    }

    async forget(logicalIds) {
        await this.ready();
        const ids = [...new Set([...logicalIds].map(id => String(id)))];
        for (const id of ids) this.visits.delete(id);
        if (ids.length) await this.enqueue(() => this.storage.remove(ids.map(id => VISIT + id)));
    }
}

export class RecoveryStore extends StorageQueue {
    constructor({ storage, clock = Date.now }) {
        super(storage);
        this.clock = clock;
        this.records = new Map();
        this.enabled = false;
        this.policyEpoch = 0;
        this.hydrated = false;
        this.acceptingCaptures = false;
        this.loading = this.hydrate();
    }

    async hydrate() {
        const values = await this.storage.get(null);
        this.enabled = values[ENABLED] === true;
        this.initialEnabled = this.enabled;
        this.hydrated = true;
        this.acceptingCaptures = this.enabled && this.policyEpoch === 0;
        for (const [key, value] of Object.entries(values)) {
            if (key.startsWith(RECOVERY) && value && key === RECOVERY + value.recoveryId) this.records.set(value.recoveryId, value);
        }
        // An interrupted opt-out must not leave deleted URLs retained after restart.
        await this.prune();
    }

    ready() { return this.loading; }

    consentAtReceipt() {
        const epoch = this.policyEpoch;
        // Cold listeners use the persisted policy read that preceded later configuration, not whatever policy happens to be enabled when an awaited deletion resumes.
        if (!this.hydrated) return this.ready().then(() => ({ enabled: epoch === 0 && this.initialEnabled, epoch }));
        return Promise.resolve({ enabled: this.acceptingCaptures, epoch });
    }

    permits(consent) { return consent.enabled && this.enabled && this.acceptingCaptures && consent.epoch === this.policyEpoch; }

    /**
     * Resolves an already-captured consent receipt against the durable policy/epoch before callers read recency or
     * repository metadata. Disabled recovery or any superseded epoch resolves to null so callers can return early.
     */
    async authorizeCapture(receipt = this.consentAtReceipt()) {
        await this.ready();
        const consent = await receipt;
        return this.permits(consent) ? consent : null;
    }

    async prune() {
        const cutoff = this.clock() - 30 * 86400000;
        const entries = [...this.records.values()].sort((a, b) => b.deletedAt - a.deletedAt || b.ordinal - a.ordinal);
        const discard = entries.filter((record, index) => !this.enabled || !Number.isFinite(record.deletedAt) || record.deletedAt < cutoff || index >= 100);
        for (const record of discard) this.records.delete(record.recoveryId);
        if (discard.length) await this.enqueue(() => this.storage.remove(discard.map(record => RECOVERY + record.recoveryId)));
    }

    async configure(enabled) {
        const epoch = ++this.policyEpoch;
        // Consent changes invalidate pending captures immediately; an opt-in is not effective until its own persistence operation succeeds.
        this.acceptingCaptures = false;
        await this.ready();
        await this.enqueue(async () => {
            await this.storage.set({ [ENABLED]: Boolean(enabled) });
            this.enabled = Boolean(enabled);
            this.acceptingCaptures = this.enabled && epoch === this.policyEpoch;
        });
        await this.prune();
    }

    async capture({ title, url, sourceSessionId, lastViewedAt, logicalId = null }, receipt = this.consentAtReceipt()) {
        const consent = await receipt;
        await this.ready();
        if (!this.permits(consent)) return null;
        const record = await this.enqueue(async () => {
            if (!this.permits(consent)) return null;
            const value = { recoveryId: crypto.randomUUID(), logicalId: logicalId ?? null, restoredLogicalId: null, title, url, sourceSessionId, lastViewedAt, deletedAt: this.clock(), ordinal: Math.max(0, ...[...this.records.values()].map(entry => entry.ordinal || 0)) + 1 };
            await this.storage.set({ [RECOVERY + value.recoveryId]: value });
            this.records.set(value.recoveryId, value);
            return value;
        });
        await this.prune();
        return record;
    }

    async list() {
        await this.ready();
        await this.prune();
        return [...this.records.values()].sort((a, b) => b.deletedAt - a.deletedAt || b.ordinal - a.ordinal);
    }

    async update(record) {
        const receipt = this.consentAtReceipt();
        await this.ready();
        const consent = await receipt;
        await this.enqueue(async () => {
            if (!this.permits(consent) || !this.records.has(record.recoveryId)) throw new Error('Recovery entry is no longer available');
            // Remember a successfully created logical record even if journaling fails. Retrying in this worker must not create a second logical record.
            this.records.set(record.recoveryId, record);
            await this.storage.set({ [RECOVERY + record.recoveryId]: record });
        });
    }

    async remove(recoveryId) {
        await this.ready();
        await this.enqueue(() => this.storage.remove(RECOVERY + recoveryId));
        this.records.delete(recoveryId);
    }

}

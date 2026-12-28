// Bounded protocol shared by the background runtime and sidebar for non-blocking legacy bookmark import status.
// Payloads intentionally carry only phase/counts/current title/error: never bookmark IDs, folder trees or logical node lists.

export const LEGACY_MIGRATION_PHASES = Object.freeze(['idle', 'checking', 'importing', 'done', 'error']);

export const LEGACY_MIGRATION_MESSAGE_TYPES = Object.freeze({
    GET: 'GET_LEGACY_MIGRATION_STATUS',
    RETRY: 'RETRY_LEGACY_MIGRATION',
    CHANGED: 'LEGACY_MIGRATION_STATUS_CHANGED'
});

const MAX_TITLE_LENGTH = 160;
const MAX_ERROR_LENGTH = 300;

function boundedNonNegativeInteger(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(numeric));
}

function boundedText(value, limit) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

/**
 * Defensive normalizer used at every cross-context boundary (progress callback, runtime message, sidebar).
 * Extra fields are dropped so future internal diagnostics can never leak bookmark/node collections into UI payloads.
 */
export function normalizeLegacyMigrationStatus(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const phase = typeof source.phase === 'string' && LEGACY_MIGRATION_PHASES.includes(source.phase) ? source.phase : 'idle';
    const totalFolders = boundedNonNegativeInteger(source.totalFolders);
    let completedFolders = boundedNonNegativeInteger(source.completedFolders);
    if (totalFolders > 0) completedFolders = Math.min(completedFolders, totalFolders);
    else if (phase !== 'idle' && phase !== 'checking') completedFolders = 0;
    return {
        phase,
        totalFolders,
        completedFolders,
        currentFolderTitle: boundedText(source.currentFolderTitle, MAX_TITLE_LENGTH),
        migratedSessions: boundedNonNegativeInteger(source.migratedSessions),
        error: boundedText(source.error, MAX_ERROR_LENGTH)
    };
}

export function createIdleLegacyMigrationStatus() {
    return normalizeLegacyMigrationStatus({ phase: 'idle' });
}

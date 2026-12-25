// Canonical IndexedDB schema metadata for the InfiniTabs logical core.
// Keeping store definitions in a dependency-free module lets both the store and the atomic write-set applier validate writes without a circular import.

/** Default production database name from the handoff schema; tests must override it with a unique disposable name. */
export const DATABASE_NAME = 'infinitabs-core';

/**
 * Current schema version. Version 1 is the historical 0.26.x schema containing the deferred opJournal write-ahead log.
 * Version 2 removes opJournal and stores every accepted action directly in the primary records; version 1 profiles are migrated during open().
 */
export const SCHEMA_VERSION = 2;

/** Default page size used when callers omit a limit. */
export const DEFAULT_PAGE_LIMIT = 100;

const defineStore = (name, keyPath, indexes = []) => Object.freeze({
    name,
    keyPath: Array.isArray(keyPath) ? Object.freeze([...keyPath]) : keyPath,
    indexes: Object.freeze(indexes.map(index => Object.freeze({
        name: index.name,
        keyPath: Array.isArray(index.keyPath) ? Object.freeze([...index.keyPath]) : index.keyPath,
        unique: Boolean(index.unique)
    })))
});

/** Exact primary object stores, key paths, and indexes. opJournal is intentionally absent; legacy rows are drained during the v1 -> v2 upgrade. */
export const STORE_DEFINITIONS = Object.freeze([
    defineStore('meta', 'key'),
    defineStore('sessions', 'sessionId'),
    defineStore('nodes', 'logicalId', [
        { name: 'byContainerLabel', keyPath: ['containerId', 'label'], unique: true },
        { name: 'bySessionId', keyPath: 'sessionId', unique: false }
    ]),
    defineStore('liveLinks', 'nativeTabId', [
        { name: 'byLogicalId', keyPath: 'logicalId', unique: false },
        { name: 'byWindowId', keyPath: 'windowId', unique: false },
        { name: 'bySessionId', keyPath: 'sessionId', unique: false }
    ]),
    defineStore('nativeGroupLinks', ['windowId', 'nativeGroupId'], [
        { name: 'byLogicalGroupId', keyPath: 'logicalGroupId', unique: false }
    ]),
    defineStore('shadowLinks', 'bookmarkId', [
        { name: 'byLogicalId', keyPath: 'logicalId', unique: true },
        { name: 'byBaseParent', keyPath: 'baseParentBookmarkId', unique: false }
    ]),
    defineStore('shadowContainers', 'containerId'),
    defineStore('exportOutbox', 'logicalId', [
        { name: 'bySeq', keyPath: 'seq', unique: false }
    ]),
    defineStore('bookmarkInbox', 'key', [
        { name: 'bySeq', keyPath: 'lastSeq', unique: false }
    ]),
    defineStore('shadowConflicts', 'conflictId')
]);

/** Fast lookup for validating store names in the hot path. */
export const STORE_DEFINITION_BY_NAME = new Map(STORE_DEFINITIONS.map(definition => [definition.name, definition]));

/** Legacy v1 opJournal store definition retained only for schema migration tests and diagnostics; v2 never creates or writes it. */
export const LEGACY_OP_JOURNAL_DEFINITION = Object.freeze({ name: 'opJournal', keyPath: 'seq', indexes: Object.freeze([]) });

/** Fresh default meta rows written during first schema creation. Sequence watermarks belonged to the removed journal and are not seeded. */
export function createDefaultMetaRecords() {
    return [
        { key: 'schemaVersion', value: SCHEMA_VERSION },
        { key: 'coreMigration', value: { state: 'not-started', version: 1, sessionsDone: [], startedAt: null, completedAt: null } },
        { key: 'rootBookmarkFolderId', value: null }
    ];
}

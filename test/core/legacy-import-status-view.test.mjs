import test from 'node:test';
import assert from 'node:assert/strict';

import {
    LEGACY_MIGRATION_MESSAGE_TYPES,
    normalizeLegacyMigrationStatus
} from '../../src/core/legacy-migration-status.js';
import { LegacyImportStatusView } from '../../src/legacy-import-status-view.js';

class FakeElement {
    constructor() {
        this.hidden = true;
        this.textContent = '';
        this.dataset = {};
        this.attributes = {};
        this.listeners = new Map();
        this.value = undefined;
        this.max = undefined;
        this.disabled = false;
        const classes = new Set();
        this.classList = {
            add: (...names) => { for (const name of names) classes.add(name); },
            remove: (...names) => { for (const name of names) classes.delete(name); },
            contains: name => classes.has(name),
            toArray: () => [...classes]
        };
    }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === 'max') this.max = Number(value);
        if (name === 'value') this.value = Number(value);
    }
    removeAttribute(name) {
        delete this.attributes[name];
        if (name === 'max') this.max = undefined;
        if (name === 'value') this.value = undefined;
    }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
    click() {
        for (const listener of this.listeners.get('click') || []) listener({ preventDefault() {} });
    }
}

function createFakeTimers() {
    const pending = new Map();
    let nextId = 1;
    return {
        setTimeout(callback, delay) {
            const id = nextId++;
            pending.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) {
            pending.delete(id);
        },
        runAll() {
            const entries = [...pending.entries()];
            pending.clear();
            for (const [, entry] of entries) entry.callback();
        },
        get size() { return pending.size; }
    };
}

function createView({ onRetry = null, timers = createFakeTimers() } = {}) {
    const root = new FakeElement();
    const text = new FakeElement();
    const detail = new FakeElement();
    const progress = new FakeElement();
    const retryButton = new FakeElement();
    const view = new LegacyImportStatusView({
        root,
        text,
        detail,
        progress,
        retryButton,
        timers,
        onRetry,
        completionHideMs: 6000
    });
    return { view, root, text, detail, progress, retryButton, timers };
}

test('status normalization keeps a bounded payload with exact keys and safe counts', () => {
    assert.deepEqual(
        Object.keys(LEGACY_MIGRATION_MESSAGE_TYPES).sort(),
        ['CHANGED', 'GET', 'RETRY']
    );
    const normalized = normalizeLegacyMigrationStatus({
        phase: 'importing',
        totalFolders: 48,
        completedFolders: 12,
        currentFolderTitle: 'A'.repeat(500),
        migratedSessions: 7,
        error: 'boom',
        bookmarkFolders: [{ id: 'secret' }],
        sessionIds: ['secret-session']
    });
    assert.deepEqual(Object.keys(normalized).sort(), ['completedFolders', 'currentFolderTitle', 'error', 'migratedSessions', 'phase', 'totalFolders']);
    assert.equal(normalized.phase, 'importing');
    assert.equal(normalized.totalFolders, 48);
    assert.equal(normalized.completedFolders, 12);
    assert.equal(normalized.migratedSessions, 7);
    assert.equal(normalized.error, 'boom');
    assert.ok(normalized.currentFolderTitle.length <= 160);
    assert.equal('bookmarkFolders' in normalized, false);
    assert.equal('sessionIds' in normalized, false);
    assert.deepEqual(normalizeLegacyMigrationStatus(null), {
        phase: 'idle',
        totalFolders: 0,
        completedFolders: 0,
        currentFolderTitle: null,
        migratedSessions: 0,
        error: null
    });
    const clamped = normalizeLegacyMigrationStatus({ phase: 'importing', totalFolders: 2, completedFolders: 9, migratedSessions: -4, error: 'x'.repeat(500) });
    assert.equal(clamped.completedFolders, 2);
    assert.equal(clamped.migratedSessions, 0);
    assert.ok(clamped.error.length <= 300);
});

test('checking state renders an indeterminate theme-aware status above the tab list', () => {
    const { view, root, text, progress, retryButton } = createView();
    view.apply({ phase: 'checking', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions: 0, error: null });
    assert.equal(root.hidden, false);
    assert.equal(root.dataset.phase, 'checking');
    assert.equal(root.classList.contains('phase-checking'), true);
    assert.equal(text.textContent, 'Checking bookmarks for saved sessions…');
    assert.equal(progress.hidden, false);
    assert.equal(progress.dataset.indeterminate, 'true');
    assert.equal(progress.attributes.value, undefined);
    assert.equal(progress.value, undefined);
    assert.equal(retryButton.hidden, true);
});

test('importing state renders a determinate progress bar with completed and total folders', () => {
    const { view, root, text, detail, progress, retryButton } = createView();
    view.apply({
        phase: 'importing',
        totalFolders: 48,
        completedFolders: 12,
        currentFolderTitle: 'Research Notes',
        migratedSessions: 5,
        error: null
    });
    assert.equal(root.hidden, false);
    assert.equal(root.dataset.phase, 'importing');
    assert.equal(root.dataset.completedFolders, '12');
    assert.equal(root.dataset.totalFolders, '48');
    assert.equal(text.textContent, 'Importing saved sessions from bookmarks — 12 of 48');
    assert.equal(progress.hidden, false);
    assert.equal(progress.dataset.indeterminate, undefined);
    assert.equal(progress.max, 48);
    assert.equal(progress.value, 12);
    assert.match(detail.textContent, /Research Notes/);
    assert.equal(retryButton.hidden, true);
});

test('done state shows a brief completion message and auto-hides; error state offers a non-blocking retry path', () => {
    const retryCalls = [];
    const timers = createFakeTimers();
    const { view, root, text, detail, progress, retryButton } = createView({
        onRetry: () => retryCalls.push('retry'),
        timers
    });
    view.apply({ phase: 'done', totalFolders: 2, completedFolders: 2, currentFolderTitle: null, migratedSessions: 2, error: null });
    assert.equal(root.hidden, false);
    assert.equal(root.dataset.phase, 'done');
    assert.match(text.textContent, /imported/i);
    assert.equal(progress.hidden, true);
    assert.equal(timers.size, 1, 'completion message is scheduled to hide briefly');
    timers.runAll();
    assert.equal(root.hidden, true);
    assert.equal(root.dataset.phase, 'idle');

    view.apply({ phase: 'error', totalFolders: 2, completedFolders: 1, currentFolderTitle: null, migratedSessions: 1, error: 'Bookmark read failed' });
    assert.equal(root.hidden, false);
    assert.equal(root.dataset.phase, 'error');
    assert.equal(root.classList.contains('phase-error'), true);
    assert.match(text.textContent, /import/i);
    assert.match(detail.textContent, /Bookmark read failed/);
    assert.equal(progress.hidden, true);
    assert.equal(retryButton.hidden, false);
    assert.equal(retryButton.disabled, false);
    retryButton.click();
    assert.deepEqual(retryCalls, ['retry']);

    view.apply({ phase: 'checking', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions: 0, error: null });
    assert.equal(retryButton.hidden, true, 'retry affordance hides once a retry is in progress');
    assert.equal(timers.size, 0);
    view.apply({ phase: 'idle', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions: 0, error: null });
    assert.equal(root.hidden, true);
});

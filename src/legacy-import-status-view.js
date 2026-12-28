// Theme-aware, non-blocking sidebar status presenter for background legacy bookmark import.
// The view is intentionally DOM-light: sidebar.js passes elements, while Node tests can pass tiny stubs.

import { normalizeLegacyMigrationStatus } from './core/legacy-migration-status.js';

const DEFAULT_COMPLETION_HIDE_MS = 6000;

function setHidden(element, hidden) {
    if (!element) return;
    element.hidden = Boolean(hidden);
}

export class LegacyImportStatusView {
    constructor({
        root,
        text,
        detail = null,
        progress = null,
        retryButton = null,
        onRetry = null,
        timers = null,
        completionHideMs = DEFAULT_COMPLETION_HIDE_MS
    } = {}) {
        if (!root || !text) throw new TypeError('LegacyImportStatusView requires root and text elements');
        this.root = root;
        this.text = text;
        this.detail = detail;
        this.progress = progress;
        this.retryButton = retryButton;
        this.onRetry = typeof onRetry === 'function' ? onRetry : null;
        this.timers = timers ?? {
            setTimeout: (callback, delay) => setTimeout(callback, delay),
            clearTimeout: handle => clearTimeout(handle)
        };
        this.completionHideMs = Number.isFinite(completionHideMs) && completionHideMs >= 0 ? completionHideMs : DEFAULT_COMPLETION_HIDE_MS;
        this.hideTimer = null;
        this.status = normalizeLegacyMigrationStatus({ phase: 'idle' });
        if (this.retryButton && typeof this.retryButton.addEventListener === 'function') {
            this.retryButton.addEventListener('click', () => {
                if (typeof this.onRetry === 'function') this.onRetry();
            });
        }
        this.apply(this.status);
    }

    #clearHideTimer() {
        if (this.hideTimer === null) return;
        this.timers.clearTimeout(this.hideTimer);
        this.hideTimer = null;
    }

    #setPhase(phase) {
        this.root.dataset.phase = phase;
        if (this.root.classList) {
            for (const candidate of ['checking', 'importing', 'done', 'error']) {
                this.root.classList.remove(`phase-${candidate}`);
            }
            if (phase !== 'idle') this.root.classList.add(`phase-${phase}`);
        }
    }

    #renderProgress(status) {
        if (!this.progress) return;
        const { phase, totalFolders, completedFolders } = status;
        if (phase === 'checking') {
            this.progress.hidden = false;
            this.progress.dataset.indeterminate = 'true';
            // Native <progress> without a value renders the browser's indeterminate animation; no max/value attrs are set.
            this.progress.removeAttribute('value');
            this.progress.removeAttribute('max');
            return;
        }
        if (phase === 'importing') {
            this.progress.hidden = false;
            delete this.progress.dataset.indeterminate;
            const max = Math.max(1, totalFolders);
            this.progress.setAttribute('max', String(max));
            this.progress.setAttribute('value', String(Math.min(completedFolders, max)));
            this.progress.max = max;
            this.progress.value = Math.min(completedFolders, max);
            return;
        }
        this.progress.hidden = true;
        delete this.progress.dataset.indeterminate;
    }

    apply(rawStatus) {
        const status = normalizeLegacyMigrationStatus(rawStatus);
        this.status = status;
        this.#clearHideTimer();
        this.#setPhase(status.phase);
        this.root.hidden = status.phase === 'idle';
        if (this.root.dataset) {
            this.root.dataset.completedFolders = String(status.completedFolders);
            this.root.dataset.totalFolders = String(status.totalFolders);
            this.root.dataset.migratedSessions = String(status.migratedSessions);
        }
        this.root.setAttribute?.('aria-busy', status.phase === 'checking' || status.phase === 'importing' ? 'true' : 'false');
        setHidden(this.retryButton, true);
        if (this.retryButton) this.retryButton.disabled = false;

        switch (status.phase) {
            case 'checking':
                this.text.textContent = 'Checking bookmarks for saved sessions…';
                if (this.detail) {
                    this.detail.textContent = '';
                    this.detail.hidden = true;
                }
                this.#renderProgress(status);
                break;
            case 'importing':
                this.text.textContent = `Importing saved sessions from bookmarks — ${status.completedFolders} of ${status.totalFolders}`;
                if (this.detail) {
                    this.detail.textContent = status.currentFolderTitle ? `Current folder: ${status.currentFolderTitle}` : '';
                    this.detail.hidden = !status.currentFolderTitle;
                }
                this.#renderProgress(status);
                break;
            case 'done':
                this.text.textContent = status.migratedSessions > 0
                    ? `Saved sessions imported from bookmarks (${status.migratedSessions}).`
                    : 'Saved sessions are up to date.';
                if (this.detail) {
                    this.detail.textContent = '';
                    this.detail.hidden = true;
                }
                this.#renderProgress(status);
                this.hideTimer = this.timers.setTimeout(() => {
                    this.hideTimer = null;
                    this.apply({ ...this.status, phase: 'idle', currentFolderTitle: null, error: null });
                }, this.completionHideMs);
                break;
            case 'error':
                this.text.textContent = 'Saved session import needs attention.';
                if (this.detail) {
                    this.detail.textContent = status.error ? `Bookmark import paused: ${status.error}` : 'Bookmark import paused; retry to resume.';
                    this.detail.hidden = false;
                }
                this.#renderProgress(status);
                setHidden(this.retryButton, false);
                if (this.retryButton) this.retryButton.disabled = false;
                break;
            default:
                this.text.textContent = '';
                if (this.detail) {
                    this.detail.textContent = '';
                    this.detail.hidden = true;
                }
                this.#renderProgress(status);
                break;
        }
    }

    getStatus() {
        return { ...this.status };
    }

    dispose() {
        this.#clearHideTimer();
    }
}

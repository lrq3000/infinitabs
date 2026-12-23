// options.js
import { TabDisplaySettings } from './ui/tab-display-settings.js';
import { HotkeyRegistry } from './hotkeys/registry.js';
import { HotkeySettingsView } from './hotkeys/settings-view.js';

// The sidebar writes this preference to extension-origin localStorage, which is shared with the options tab.
const THEME_KEY = 'infiniTabsTheme';
function applyTheme() {
  document.documentElement.classList.toggle('dark-mode', localStorage.getItem(THEME_KEY) === 'dark');
}

applyTheme();
window.addEventListener('storage', (event) => {
  if (event.storageArea === localStorage && (event.key === THEME_KEY || event.key === null)) applyTheme();
});

const hotkeys = new HotkeySettingsView({ root: document.getElementById('hotkeys-settings'), registry: new HotkeyRegistry({ chrome }) });
hotkeys.mount();
window.addEventListener('pagehide', () => hotkeys.dispose());

const confirmDeleteCheckbox = document.getElementById('confirm-delete-checkbox');
const selectLastActiveCheckbox = document.getElementById('select-last-active-checkbox');
const maxTabHistoryInput = document.getElementById('max-tab-history-input');
const historySizeInput = document.getElementById('history-size-input');
const reloadOnRestartCheckbox = document.getElementById('reload-on-restart-checkbox');
const activeTabColorInput = document.getElementById('active-tab-color-input');
const selectedTabColorInput = document.getElementById('selected-tab-color-input');
const nameSessionsWithWordsCheckbox = document.getElementById('name-sessions-with-words-checkbox');
const statusDiv = document.getElementById('status');
const tabDisplaySelect = document.getElementById('tab-display-mode');

// Defaults
const DEFAULT_CONFIRM_DELETE = true;
const DEFAULT_SELECT_LAST_ACTIVE = true;
const DEFAULT_MAX_TAB_HISTORY = 100;
const DEFAULT_HISTORY_SIZE = 50;
const DEFAULT_RELOAD_ON_RESTART = false;
const DEFAULT_NAME_SESSIONS_WITH_WORDS = true;

// Restore options
function restoreOptions() {
  chrome.storage.local.get({
    confirmDeleteLogicalTab: DEFAULT_CONFIRM_DELETE,
    selectLastActiveTab: DEFAULT_SELECT_LAST_ACTIVE,
    maxTabHistory: DEFAULT_MAX_TAB_HISTORY,
    historySize: DEFAULT_HISTORY_SIZE,
    reloadOnRestart: DEFAULT_RELOAD_ON_RESTART,
    activeTabBg: '',
    selectedTabBg: '',
    nameSessionsWithWords: DEFAULT_NAME_SESSIONS_WITH_WORDS,
    tabDisplayMode: 'compact'
  }, (items) => {
    confirmDeleteCheckbox.checked = items.confirmDeleteLogicalTab;
    selectLastActiveCheckbox.checked = items.selectLastActiveTab;
    maxTabHistoryInput.value = items.maxTabHistory;
    historySizeInput.value = items.historySize;
    reloadOnRestartCheckbox.checked = items.reloadOnRestart;
    activeTabColorInput.value = items.activeTabBg;
    selectedTabColorInput.value = items.selectedTabBg;
    nameSessionsWithWordsCheckbox.checked = items.nameSessionsWithWords;
    tabDisplaySelect.value = TabDisplaySettings.normalize(items.tabDisplayMode);
  });
}

// Normalize color before save, ensures only valid CSS colors are saved
function normalizeColor(value) {
  const v = value.trim();
  return v && CSS.supports('color', v) ? v : '';
}

// Save options
function saveOptions() {
  const confirmDelete = confirmDeleteCheckbox.checked;
  const selectLastActive = selectLastActiveCheckbox.checked;
  const parsedMaxTabHistory = parseInt(maxTabHistoryInput.value, 10);
  const maxTabHistory = Number.isFinite(parsedMaxTabHistory)
    ? Math.min(500, Math.max(10, parsedMaxTabHistory))
    : DEFAULT_MAX_TAB_HISTORY;
  const historySize = parseInt(historySizeInput.value, 10) || 50;
  const reloadOnRestart = reloadOnRestartCheckbox.checked;
  const activeTabBg = normalizeColor(activeTabColorInput.value);
  const selectedTabBg = normalizeColor(selectedTabColorInput.value);
  const nameSessionsWithWords = nameSessionsWithWordsCheckbox.checked;
  chrome.storage.local.set({
    confirmDeleteLogicalTab: confirmDelete,
    selectLastActiveTab: selectLastActive,
    maxTabHistory: maxTabHistory,
    historySize: historySize,
    reloadOnRestart: reloadOnRestart,
    activeTabBg: activeTabBg,
    selectedTabBg: selectedTabBg,
    nameSessionsWithWords: nameSessionsWithWords,
    tabDisplayMode: TabDisplaySettings.normalize(tabDisplaySelect.value)
  }, () => {
    // Update status to let user know options were saved.
    statusDiv.style.opacity = '1';
    setTimeout(() => {
      statusDiv.style.opacity = '0';
    }, 1500);
  });
}

// Helper for debouncing
function debounce(func, wait) {
  let timeout;
  return function(...args) {
    const context = this;
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(context, args), wait);
  };
}

const debouncedSaveOptions = debounce(saveOptions, 250);

document.addEventListener('DOMContentLoaded', restoreOptions);
tabDisplaySelect.addEventListener('change', saveOptions);
confirmDeleteCheckbox.addEventListener('change', saveOptions);
selectLastActiveCheckbox.addEventListener('change', saveOptions);
maxTabHistoryInput.addEventListener('change', saveOptions);
historySizeInput.addEventListener('change', saveOptions);
reloadOnRestartCheckbox.addEventListener('change', saveOptions);
activeTabColorInput.addEventListener('input', debouncedSaveOptions);
selectedTabColorInput.addEventListener('input', debouncedSaveOptions);
nameSessionsWithWordsCheckbox.addEventListener('change', saveOptions);

// Keep recovery policy behind the worker-owned store: writing a raw checkbox preference must never bypass opt-out cleanup or accidentally retain deleted URLs.
const mruRecoveryCheckbox = document.getElementById('mru-recovery-checkbox');
const mruRecoveryStatus = document.getElementById('mru-recovery-status');
async function configureMruRecovery(message = { type: 'MRU_RECOVERY_STATUS' }) {
  mruRecoveryCheckbox.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (response?.error || !response) throw new Error(response?.error || 'MRU background is unavailable');
    mruRecoveryCheckbox.checked = response.enabled;
    mruRecoveryStatus.textContent = response.enabled ? `${response.count} deleted tab(s) available for recovery.` : 'Deleted-tab recovery is off; deleted tabs are not retained by MRU.';
  } catch (error) { mruRecoveryStatus.textContent = error.message; }
  finally { mruRecoveryCheckbox.disabled = false; }
}
document.addEventListener('DOMContentLoaded', () => configureMruRecovery());
mruRecoveryCheckbox.addEventListener('change', () => {
  if (!mruRecoveryCheckbox.checked && !confirm('Turn off recovery and clear its saved deleted-tab entries? Existing logical tabs will not be deleted.')) {
    mruRecoveryCheckbox.checked = true;
    return;
  }
  configureMruRecovery({ type: 'MRU_RECOVERY_CONFIGURE', enabled: mruRecoveryCheckbox.checked });
});

// Smart Bookmark Shadow settings/controls. All shadow state lives behind the background runtime message contract; options.js only validates/clamps UI inputs and never imports core modules that touch background state.
const SHADOW_DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  quietDelayMs: 120000,
  maxDelayMs: 600000,
  batchSize: 100,
  externalContentImport: 'unmounted-only',
  externalOrderImport: 'nonconflicting',
  externalDeletePolicy: 'confirm',
  externalLiveChangePolicy: 'never-auto-navigate',
  importManualBookmarksInManagedFolders: true
});
const SHADOW_QUIET_MIN_MINUTES = 0.25;
const SHADOW_QUIET_MAX_MINUTES = 60;
const SHADOW_MAX_DELAY_MIN_MINUTES = 0.25;
const SHADOW_DEFAULT_QUIET_MINUTES = SHADOW_DEFAULT_SETTINGS.quietDelayMs / 60000;
const SHADOW_DEFAULT_MAX_MINUTES = SHADOW_DEFAULT_SETTINGS.maxDelayMs / 60000;
const SHADOW_CONFLICT_CHOICES = Object.freeze([
  Object.freeze({ choice: 'restore-bookmark', label: 'Restore bookmark from IndexedDB (local state wins)' }),
  Object.freeze({ choice: 'dismiss-keep-detached', label: 'Keep local only (detach bookmark)' }),
  Object.freeze({ choice: 'delete-logical', label: 'Delete local logical tab/session…', destructive: true })
]);
const SHADOW_RESTORE_SOURCE_LIMIT = 200;
const SHADOW_CONFLICT_RENDER_LIMIT = 100;

function clampShadowMinutes(value, min, max, fallback) {
  // Empty/whitespace number input values coerce to 0 in JavaScript, so reject them explicitly and restore the previous valid value.
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

/** Clamps minutes inputs to the verified coordinator-valid ranges and converts cleanly to milliseconds. */
function normalizeShadowDelayInputs(quietValue, maxValue, previous = { quietMinutes: SHADOW_DEFAULT_QUIET_MINUTES, maxMinutes: SHADOW_DEFAULT_MAX_MINUTES }) {
  const previousQuiet = clampShadowMinutes(previous.quietMinutes, SHADOW_QUIET_MIN_MINUTES, SHADOW_QUIET_MAX_MINUTES, SHADOW_DEFAULT_QUIET_MINUTES);
  const previousMaxRaw = clampShadowMinutes(previous.maxMinutes, SHADOW_MAX_DELAY_MIN_MINUTES, Number.MAX_VALUE, SHADOW_DEFAULT_MAX_MINUTES);
  const previousMax = Number.isFinite(previousMaxRaw) ? Math.max(previousMaxRaw, previousQuiet) : Math.max(SHADOW_DEFAULT_MAX_MINUTES, previousQuiet);
  const quietMinutes = clampShadowMinutes(quietValue, SHADOW_QUIET_MIN_MINUTES, SHADOW_QUIET_MAX_MINUTES, previousQuiet);
  // Max delay has no arbitrary upper cap: it only needs to stay finite and >= the quiet delay so coordinator validation accepts it.
  let maxMinutes = clampShadowMinutes(maxValue, SHADOW_MAX_DELAY_MIN_MINUTES, Number.MAX_VALUE, Math.max(previousMax, quietMinutes));
  if (!Number.isFinite(maxMinutes)) maxMinutes = Math.max(previousMax, quietMinutes);
  if (maxMinutes < quietMinutes) maxMinutes = quietMinutes;
  return {
    quietMinutes,
    maxMinutes,
    quietDelayMs: Math.round(quietMinutes * 60000),
    maxDelayMs: Math.round(maxMinutes * 60000)
  };
}

function formatShadowMinutes(minutes) {
  return String(Math.round(minutes * 10000) / 10000);
}

function formatShadowTimestamp(value) {
  if (value === null || value === undefined || value === '') return 'Never';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 'Never';
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return 'Never';
  try {
    return date.toLocaleString();
  } catch {
    return date.toISOString();
  }
}

function displayShadowValue(value) {
  if (value === undefined || value === null || value === '') return '(none)';
  if (typeof value === 'object') {
    try { return JSON.stringify(value).slice(0, 240); } catch { return String(value); }
  }
  return String(value);
}

/** Extracts the restored/created session ID from RESTORE_SESSION_FROM_BOOKMARKS result shapes (array mappings or single result object). */
function extractRestoredSessionId(response) {
  const pick = value => {
    if (typeof value === 'string' && value.length > 0) return value;
    if (Array.isArray(value)) {
      for (const item of value) {
        const id = pick(item);
        if (id) return id;
      }
      return null;
    }
    if (value && typeof value === 'object') {
      for (const key of ['sessionId', 'id', 'mappedSessionId']) {
        if (typeof value[key] === 'string' && value[key].length > 0) return value[key];
      }
      for (const key of ['mappings', 'sessions', 'restored', 'result']) {
        if (value[key] !== undefined) {
          const id = pick(value[key]);
          if (id) return id;
        }
      }
    }
    return null;
  };
  if (!response || typeof response !== 'object') return null;
  return pick(response.result) ?? pick(response.mappings) ?? pick(response.sessionId);
}

/** Builds defensive local/bookmark comparison lines from real shadowConflicts record fields (localSnapshot/externalSnapshot/baseSnapshot plus legacy top-level fallbacks). */
function describeShadowConflict(conflict) {
  const lines = [];
  const local = conflict.localSnapshot && typeof conflict.localSnapshot === 'object' ? conflict.localSnapshot : {};
  const external = conflict.externalSnapshot && typeof conflict.externalSnapshot === 'object' ? conflict.externalSnapshot : {};
  const localValue = conflict.localValue ?? local.localValue ?? local;
  const externalValue = conflict.externalValue ?? external.externalValue ?? external;
  const localNode = local.node ?? null;
  const localTitle = local.title ?? localValue.title ?? localNode?.title ?? conflict.localTitle ?? (conflict.type === 'content' ? undefined : conflict.baseTitle);
  const localUrl = local.url ?? localValue.url ?? localNode?.url ?? conflict.localUrl;
  const externalTitle = external.title ?? externalValue.title ?? conflict.externalTitle ?? conflict.expectedTitle;
  const externalUrl = external.url ?? externalValue.url ?? conflict.externalUrl ?? conflict.expectedUrl;
  if (conflict.type === 'content') {
    lines.push(`Local logical (IndexedDB): title="${displayShadowValue(localTitle)}" url="${displayShadowValue(localUrl)}"`);
    lines.push(`Bookmark snapshot: title="${displayShadowValue(externalTitle)}" url="${displayShadowValue(externalUrl)}"`);
    if (local.live === true) lines.push('The logical tab is currently open/live; external content is never auto-navigated.');
  } else if (conflict.type === 'move') {
    lines.push(`Local logical: title="${displayShadowValue(localNode?.title ?? local.title)}" url="${displayShadowValue(localNode?.url ?? local.url)}"`);
    lines.push(`Bookmark position: parent=${displayShadowValue(external.parentId)} index=${displayShadowValue(external.index)} container=${displayShadowValue(external.containerId)}`);
  } else if (conflict.type === 'delete') {
    if (external.removed === true) lines.push('Bookmark was removed externally.');
    else lines.push(`Bookmark snapshot: title="${displayShadowValue(externalTitle)}" url="${displayShadowValue(externalUrl)}"`);
    lines.push(`Local logical tab: title="${displayShadowValue(localNode?.title ?? local.tombstone?.title)}" url="${displayShadowValue(localNode?.url ?? local.tombstone?.url)}"`);
  } else if (conflict.type === 'folder' || conflict.type === 'session-folder') {
    if (external.removed === true) lines.push('Bookmark folder was removed externally.');
    if (external.remainingChildCount !== undefined) lines.push(`Bookmark folder still contains ${external.remainingChildCount} child item(s).`);
    if (external.error !== undefined) lines.push(`External folder error: ${displayShadowValue(external.error)}`);
    if (local.operation === 'delete') lines.push('Local state: logical item deleted while the bookmark folder still exists.');
    if (localTitle !== undefined || localNode?.title !== undefined) lines.push(`Local logical item: title="${displayShadowValue(localNode?.title ?? localTitle)}"`);
    if (conflict.type === 'session-folder') lines.push('Affects an entire session folder mirror; deleting the logical session also cleans its mirrored bookmarks when shadow is enabled.');
  } else {
    if (localTitle !== undefined || externalTitle !== undefined) {
      lines.push(`Local title="${displayShadowValue(localTitle)}" url="${displayShadowValue(localUrl)}"`);
      lines.push(`Bookmark title="${displayShadowValue(externalTitle)}" url="${displayShadowValue(externalUrl)}"`);
    }
  }
  if (lines.length === 0) {
    lines.push(`Local snapshot: ${displayShadowValue(local)}`);
    lines.push(`Bookmark snapshot: ${displayShadowValue(external)}`);
  }
  return lines;
}

class BookmarkShadowOptionsController {
  constructor() {
    this.enabledCheckbox = document.getElementById('bookmarkShadowEnabled');
    this.disabledNotice = document.getElementById('bookmark-shadow-disabled-notice');
    this.statusEnabled = document.getElementById('bookmark-shadow-status-enabled');
    this.pendingOutbox = document.getElementById('bookmark-shadow-pending-outbox');
    this.pendingInbox = document.getElementById('bookmark-shadow-pending-inbox');
    this.unresolvedConflicts = document.getElementById('bookmark-shadow-unresolved-conflicts');
    this.missingFolders = document.getElementById('bookmark-shadow-missing-folders');
    this.lastExport = document.getElementById('bookmark-shadow-last-export');
    this.lastErrorText = document.getElementById('bookmark-shadow-last-error');
    this.lastErrorBox = document.getElementById('bookmark-shadow-last-error-box');
    this.actionError = document.getElementById('bookmark-shadow-action-error');
    this.actionNotice = document.getElementById('bookmark-shadow-action-notice');
    this.quietInput = document.getElementById('bookmark-shadow-quiet-delay-minutes');
    this.maxInput = document.getElementById('bookmark-shadow-max-delay-minutes');
    this.refreshButton = document.getElementById('bookmark-shadow-refresh');
    this.syncButton = document.getElementById('bookmark-shadow-sync-now');
    this.restoreOpenButton = document.getElementById('bookmark-shadow-restore-open');
    this.resolveButton = document.getElementById('bookmark-shadow-resolve-conflicts');
    this.conflictBadge = document.getElementById('bookmark-shadow-conflict-badge');
    this.restorePanel = document.getElementById('bookmark-shadow-restore-panel');
    this.restoreCloseButton = document.getElementById('bookmark-shadow-restore-close');
    this.restoreSourcesContainer = document.getElementById('bookmark-shadow-restore-sources');
    this.restoreConfirmation = document.getElementById('bookmark-shadow-restore-confirmation');
    this.restoreConfirmText = document.getElementById('bookmark-shadow-restore-confirm-text');
    this.restoreConfirmCheckbox = document.getElementById('bookmark-shadow-restore-confirm-checkbox');
    this.restoreConfirmButton = document.getElementById('bookmark-shadow-restore-confirm-button');
    this.restoreConfirmCancel = document.getElementById('bookmark-shadow-restore-confirm-cancel');
    this.conflictsPanel = document.getElementById('bookmark-shadow-conflicts-panel');
    this.conflictsCloseButton = document.getElementById('bookmark-shadow-conflicts-close');
    this.conflictsSummary = document.getElementById('bookmark-shadow-conflicts-summary');
    this.conflictsList = document.getElementById('bookmark-shadow-conflict-list') ?? document.getElementById('bookmark-shadow-conflicts-list');

    this.currentEnabled = SHADOW_DEFAULT_SETTINGS.enabled;
    this.lastSettings = { ...SHADOW_DEFAULT_SETTINGS };
    this.lastStatus = null;
    this.appliedDelayMinutes = { quietMinutes: SHADOW_DEFAULT_QUIET_MINUTES, maxMinutes: SHADOW_DEFAULT_MAX_MINUTES };
    this.syncInProgress = false;
    this.refreshInProgress = false;
    this.delayRequestKey = null;
    this.restoreSources = [];
    this.restoreSourcesById = new Map();
    this.pendingRestore = null;
    this.conflicts = [];
    this.conflictsById = new Map();
    this.resolvingConflicts = new Set();
    this.listeners = [];
    this.attachListeners();
  }

  on(element, eventName, handler) {
    if (!element) return;
    element.addEventListener(eventName, handler);
    this.listeners.push(() => element.removeEventListener(eventName, handler));
  }

  attachListeners() {
    this.on(this.enabledCheckbox, 'change', () => { void this.handleEnabledToggle(); });
    this.on(this.quietInput, 'change', () => { void this.commitDelayInputs(); });
    this.on(this.quietInput, 'blur', () => { void this.commitDelayInputs(); });
    this.on(this.maxInput, 'change', () => { void this.commitDelayInputs(); });
    this.on(this.maxInput, 'blur', () => { void this.commitDelayInputs(); });
    this.on(this.refreshButton, 'click', () => { void this.refreshStatus(); });
    this.on(this.syncButton, 'click', () => { void this.handleSyncNow(); });
    this.on(this.restoreOpenButton, 'click', () => { void this.openRestorePanel(); });
    this.on(this.restoreCloseButton, 'click', () => this.closeRestorePanel());
    this.on(this.restoreConfirmCheckbox, 'change', () => {
      this.restoreConfirmButton.disabled = !this.restoreConfirmCheckbox.checked || !this.pendingRestore;
    });
    this.on(this.restoreConfirmButton, 'click', () => { void this.confirmRestore(); });
    this.on(this.restoreConfirmCancel, 'click', () => this.hideRestoreConfirmation());
    this.on(this.restoreSourcesContainer, 'click', event => this.handleRestoreSourceClick(event));
    this.on(this.resolveButton, 'click', () => { void this.openConflictsPanel(); });
    this.on(this.conflictsCloseButton, 'click', () => this.closeConflictsPanel());
    this.on(this.conflictsList, 'click', event => this.handleConflictClick(event));
    this.on(this.conflictsList, 'change', event => this.handleConflictChange(event));
  }

  dispose() {
    for (const remove of this.listeners.splice(0)) remove();
  }

  async init() {
    if (!this.enabledCheckbox) return;
    this.applySettings(SHADOW_DEFAULT_SETTINGS);
    this.applyStatus({ enabled: true, pendingOutboxCount: 0, pendingInboxCount: 0, unresolvedConflictCount: 0, lastSuccessfulExportAt: null, lastError: null, missingFolderCount: 0 });
    await this.refreshStatus({ suppressError: false });
  }

  async sendShadowMessage(message) {
    try {
      const runtime = typeof chrome !== 'undefined' ? chrome?.runtime : undefined;
      if (!runtime || typeof runtime.sendMessage !== 'function') {
        return { ok: false, code: 'BACKGROUND_UNAVAILABLE', error: 'Smart Bookmark Shadow background is unavailable.' };
      }
      const response = await runtime.sendMessage(message);
      if (response && response.ok === true) return response;
      if (response && response.ok === false) {
        return {
          ok: false,
          code: typeof response.code === 'string' && response.code ? response.code : 'ERROR',
          error: typeof response.error === 'string' && response.error ? response.error : 'Smart Bookmark Shadow request failed.'
        };
      }
      if (response && typeof response === 'object' && response.error) {
        return { ok: false, code: response.code || 'ERROR', error: String(response.error) };
      }
      return { ok: false, code: 'NO_RESPONSE', error: 'Smart Bookmark Shadow background returned no response.' };
    } catch (error) {
      return {
        ok: false,
        code: error && error.code ? error.code : 'MESSAGE_FAILED',
        error: error && error.message ? error.message : String(error)
      };
    }
  }

  clearActionError() {
    if (!this.actionError) return;
    this.actionError.textContent = '';
    this.actionError.classList.add('hidden');
  }

  showActionError(message) {
    if (this.actionError) {
      this.actionError.textContent = String(message ?? 'Unknown error');
      this.actionError.classList.remove('hidden');
    }
    if (this.actionNotice) this.actionNotice.classList.add('hidden');
  }

  clearActionNotice() {
    if (!this.actionNotice) return;
    this.actionNotice.textContent = '';
    this.actionNotice.classList.add('hidden');
  }

  showActionNotice(message) {
    if (!this.actionNotice) return;
    this.actionNotice.textContent = String(message ?? '');
    this.actionNotice.classList.remove('hidden');
    if (this.actionError) this.actionError.classList.add('hidden');
  }

  updateEnabledUi(enabled) {
    this.currentEnabled = Boolean(enabled);
    if (this.disabledNotice) this.disabledNotice.classList.toggle('hidden', this.currentEnabled);
    if (this.statusEnabled) {
      this.statusEnabled.textContent = this.currentEnabled
        ? 'Enabled — bookmark shadow active'
        : 'Disabled — bookmarks are a stale snapshot until re-enabled';
    }
    this.updateSyncButtonState();
  }

  updateSyncButtonState() {
    if (!this.syncButton) return;
    const disabled = !this.currentEnabled || this.syncInProgress;
    this.syncButton.disabled = disabled;
    this.syncButton.title = !this.currentEnabled
      ? 'Shadow is disabled; IndexedDB changes are queued and exported when re-enabled.'
      : (this.syncInProgress ? 'Bookmark sync is running…' : 'Export pending IndexedDB changes to bookmarks.');
  }

  applySettings(settings, fallback = {}) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const enabled = typeof source.enabled === 'boolean'
      ? source.enabled
      : (typeof fallback.enabled === 'boolean' ? fallback.enabled : this.currentEnabled);
    const quietMsRaw = source.quietDelayMs !== undefined ? Number(source.quietDelayMs) : Number(fallback.quietDelayMs);
    const maxMsRaw = source.maxDelayMs !== undefined ? Number(source.maxDelayMs) : Number(fallback.maxDelayMs);
    const quietDelayMs = Number.isFinite(quietMsRaw) && quietMsRaw >= 0 ? quietMsRaw : (this.lastSettings?.quietDelayMs ?? SHADOW_DEFAULT_SETTINGS.quietDelayMs);
    const maxDelayMs = Number.isFinite(maxMsRaw) && maxMsRaw >= 0 ? maxMsRaw : (this.lastSettings?.maxDelayMs ?? SHADOW_DEFAULT_SETTINGS.maxDelayMs);
    const quietMinutes = quietDelayMs / 60000;
    const maxMinutes = maxDelayMs / 60000;
    if (this.enabledCheckbox) this.enabledCheckbox.checked = enabled;
    if (this.quietInput) this.quietInput.value = formatShadowMinutes(quietMinutes);
    if (this.maxInput) this.maxInput.value = formatShadowMinutes(maxMinutes);
    this.appliedDelayMinutes = { quietMinutes, maxMinutes };
    this.lastSettings = { ...SHADOW_DEFAULT_SETTINGS, ...source, enabled, quietDelayMs, maxDelayMs };
    this.updateEnabledUi(enabled);
  }

  applyStatus(status) {
    if (!status || typeof status !== 'object') return;
    const enabled = typeof status.enabled === 'boolean' ? status.enabled : this.currentEnabled;
    this.lastStatus = status;
    this.updateEnabledUi(enabled);
    const count = value => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);
    const pendingOutboxCount = count(status.pendingOutboxCount);
    if (this.pendingOutbox) this.pendingOutbox.textContent = String(pendingOutboxCount);
    if (this.pendingInbox) this.pendingInbox.textContent = String(count(status.pendingInboxCount));
    const conflictCount = count(status.unresolvedConflictCount);
    if (this.unresolvedConflicts) this.unresolvedConflicts.textContent = String(conflictCount);
    if (this.missingFolders) this.missingFolders.textContent = String(count(status.missingFolderCount));
    if (this.lastExport) this.lastExport.textContent = formatShadowTimestamp(status.lastSuccessfulExportAt);
    const lastError = typeof status.lastError === 'string' && status.lastError.length > 0 ? status.lastError : null;
    if (this.lastErrorText) this.lastErrorText.textContent = lastError ?? 'None';
    if (this.lastErrorBox) {
      if (lastError) {
        this.lastErrorBox.textContent = lastError;
        this.lastErrorBox.classList.remove('hidden');
      } else {
        this.lastErrorBox.textContent = '';
        this.lastErrorBox.classList.add('hidden');
      }
    }
    this.updateConflictBadge(conflictCount);
  }

  updateConflictBadge(conflictCount) {
    if (!this.conflictBadge) return;
    const count = Number.isFinite(Number(conflictCount)) ? Math.max(0, Number(conflictCount)) : 0;
    this.conflictBadge.textContent = String(count);
    this.conflictBadge.classList.toggle('hidden', count <= 0);
    if (this.resolveButton) {
      this.resolveButton.title = count > 0 ? `${count} pending bookmark conflict(s) require explicit resolution.` : 'No pending bookmark conflicts; open to refresh the list.';
    }
  }

  applyResponse(response, { fallbackEnabled } = {}) {
    const settings = response && response.settings && typeof response.settings === 'object' ? response.settings : null;
    const status = response && response.status && typeof response.status === 'object' ? response.status : null;
    const effectiveEnabled = typeof settings?.enabled === 'boolean'
      ? settings.enabled
      : (typeof status?.enabled === 'boolean'
        ? status.enabled
        : (typeof fallbackEnabled === 'boolean' ? fallbackEnabled : this.currentEnabled));
    if (settings) this.applySettings(settings, { enabled: effectiveEnabled });
    else if (this.enabledCheckbox) {
      this.enabledCheckbox.checked = effectiveEnabled;
      this.updateEnabledUi(effectiveEnabled);
    }
    if (status) this.applyStatus(status);
  }

  async refreshStatus({ suppressError = false } = {}) {
    if (this.refreshInProgress) return false;
    this.refreshInProgress = true;
    const response = await this.sendShadowMessage({ type: 'GET_BOOKMARK_SHADOW_STATUS' });
    this.refreshInProgress = false;
    if (!response.ok) {
      if (!suppressError) this.showActionError(response.error);
      return false;
    }
    this.clearActionError();
    this.applyResponse(response, { fallbackEnabled: this.currentEnabled });
    return true;
  }

  async handleEnabledToggle() {
    if (!this.enabledCheckbox) return;
    const desiredEnabled = this.enabledCheckbox.checked;
    const previousEnabled = !desiredEnabled;
    this.enabledCheckbox.disabled = true;
    // Nonblocking warning: disable immediately after the background confirms; bookmarks remain untouched stale snapshots and IndexedDB stays authoritative.
    if (!desiredEnabled && this.disabledNotice) this.disabledNotice.classList.remove('hidden');
    const response = await this.sendShadowMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: desiredEnabled });
    this.enabledCheckbox.disabled = false;
    if (!response.ok) {
      // Revert only when the background rejected the change so the checkbox reflects actual persisted state.
      this.enabledCheckbox.checked = previousEnabled;
      this.updateEnabledUi(previousEnabled);
      this.showActionError(response.error);
      return;
    }
    this.clearActionError();
    this.applyResponse(response, { fallbackEnabled: desiredEnabled });
  }

  restoreDelayInputsFromApplied() {
    if (this.quietInput) this.quietInput.value = formatShadowMinutes(this.appliedDelayMinutes.quietMinutes);
    if (this.maxInput) this.maxInput.value = formatShadowMinutes(this.appliedDelayMinutes.maxMinutes);
  }

  async commitDelayInputs() {
    if (!this.quietInput || !this.maxInput) return;
    const normalized = normalizeShadowDelayInputs(this.quietInput.value, this.maxInput.value, this.appliedDelayMinutes);
    this.quietInput.value = formatShadowMinutes(normalized.quietMinutes);
    this.maxInput.value = formatShadowMinutes(normalized.maxMinutes);
    const currentQuietMs = Math.round(this.appliedDelayMinutes.quietMinutes * 60000);
    const currentMaxMs = Math.round(this.appliedDelayMinutes.maxMinutes * 60000);
    if (normalized.quietDelayMs === currentQuietMs && normalized.maxDelayMs === currentMaxMs) return;
    const requestKey = `${normalized.quietDelayMs}:${normalized.maxDelayMs}`;
    if (this.delayRequestKey === requestKey) return;
    this.delayRequestKey = requestKey;
    // Monotonic request sequence ensures a slower older response cannot overwrite newer accepted input settings.
    const requestSeq = (this.delayRequestSeq = (this.delayRequestSeq ?? 0) + 1);
    const previousApplied = { ...this.appliedDelayMinutes };
    // Optimistically reflect clamped values until the background response confirms persisted settings.
    this.appliedDelayMinutes = { quietMinutes: normalized.quietMinutes, maxMinutes: normalized.maxMinutes };
    const response = await this.sendShadowMessage({
      type: 'SET_BOOKMARK_SHADOW_SETTINGS',
      settings: { quietDelayMs: normalized.quietDelayMs, maxDelayMs: normalized.maxDelayMs }
    });
    if (this.delayRequestKey === requestKey) this.delayRequestKey = null;
    if (requestSeq !== this.delayRequestSeq) return;
    if (!response.ok) {
      this.appliedDelayMinutes = previousApplied;
      this.restoreDelayInputsFromApplied();
      this.showActionError(response.error);
      return;
    }
    this.clearActionError();
    this.applyResponse(response, { fallbackEnabled: this.currentEnabled });
    if (!response.settings) {
      this.appliedDelayMinutes = { quietMinutes: normalized.quietMinutes, maxMinutes: normalized.maxMinutes };
      this.restoreDelayInputsFromApplied();
    }
  }

  async handleSyncNow() {
    if (this.syncInProgress || !this.currentEnabled) return;
    this.syncInProgress = true;
    this.updateSyncButtonState();
    if (this.syncButton) this.syncButton.textContent = 'Syncing…';
    this.clearActionError();
    this.clearActionNotice();
    const response = await this.sendShadowMessage({ type: 'FLUSH_BOOKMARK_SHADOW' });
    this.syncInProgress = false;
    if (this.syncButton) this.syncButton.textContent = 'Sync bookmarks now';
    this.updateSyncButtonState();
    if (!response.ok) {
      this.showActionError(response.error);
      return;
    }
    this.applyResponse(response, { fallbackEnabled: this.currentEnabled });
  }

  openRestorePanel() {
    if (!this.restorePanel) return;
    this.restorePanel.classList.remove('hidden');
    this.hideRestoreConfirmation();
    void this.loadRestoreSources();
  }

  closeRestorePanel() {
    if (this.restorePanel) this.restorePanel.classList.add('hidden');
    this.hideRestoreConfirmation();
  }

  async loadRestoreSources() {
    if (!this.restoreSourcesContainer) return;
    this.clearActionError();
    const response = await this.sendShadowMessage({ type: 'LIST_BOOKMARK_RESTORE_SOURCES' });
    if (!response.ok) {
      this.showActionError(response.error);
      this.restoreSourcesContainer.textContent = `Unable to list bookmark restore sources: ${response.error}`;
      return;
    }
    this.restoreSources = Array.isArray(response.sources) ? response.sources : [];
    this.renderRestoreSources();
  }

  renderRestoreSources() {
    const container = this.restoreSourcesContainer;
    if (!container) return;
    container.textContent = '';
    this.restoreSourcesById = new Map();
    if (this.restoreSources.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'help-text';
      empty.textContent = 'No bookmark session folders were found under the InfiniTabs Sessions bookmark root.';
      container.appendChild(empty);
      return;
    }
    const visible = this.restoreSources.slice(0, SHADOW_RESTORE_SOURCE_LIMIT);
    for (const source of visible) {
      if (!source || typeof source !== 'object') continue;
      const bookmarkFolderId = String(source.bookmarkFolderId ?? '');
      if (!bookmarkFolderId) continue;
      this.restoreSourcesById.set(bookmarkFolderId, source);
      const row = document.createElement('div');
      row.className = 'shadow-source-row';
      row.dataset.bookmarkFolderId = bookmarkFolderId;
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.textContent = source.title ? String(source.title) : '(untitled folder)';
      row.appendChild(title);
      const meta = document.createElement('div');
      meta.className = 'help-text';
      const mappedSessionId = typeof source.mappedSessionId === 'string' && source.mappedSessionId.length > 0 ? source.mappedSessionId : null;
      const childCount = Number.isFinite(Number(source.childCount)) ? Number(source.childCount) : 0;
      meta.textContent = `Folder ID: ${bookmarkFolderId} · ${childCount} top-level item(s) · ${mappedSessionId ? `Mapped session: ${mappedSessionId}` : 'Not bound to a session'}`;
      row.appendChild(meta);
      const actions = document.createElement('div');
      actions.className = 'shadow-conflict-actions';
      const newButton = document.createElement('button');
      newButton.type = 'button';
      newButton.className = 'shadow-inline-button';
      newButton.dataset.action = 'restore-new';
      newButton.textContent = 'Restore as new session';
      actions.appendChild(newButton);
      const replaceButton = document.createElement('button');
      replaceButton.type = 'button';
      replaceButton.className = 'shadow-inline-button danger';
      replaceButton.dataset.action = 'restore-replace';
      replaceButton.textContent = 'Replace mapped session';
      replaceButton.disabled = !mappedSessionId;
      replaceButton.title = mappedSessionId
        ? `Destructively replace logical session ${mappedSessionId} with this bookmark snapshot.`
        : 'This folder is not mapped to an existing session; restore it as a new session instead.';
      actions.appendChild(replaceButton);
      row.appendChild(actions);
      container.appendChild(row);
    }
    if (this.restoreSources.length > visible.length) {
      const more = document.createElement('p');
      more.className = 'help-text';
      more.textContent = `Showing first ${visible.length} of ${this.restoreSources.length} bookmark session folders.`;
      container.appendChild(more);
    }
  }

  handleRestoreSourceClick(event) {
    const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('button[data-action]') : null;
    if (!button) return;
    const row = button.closest('.shadow-source-row');
    const bookmarkFolderId = row?.dataset?.bookmarkFolderId;
    if (!bookmarkFolderId) return;
    const source = this.restoreSourcesById.get(bookmarkFolderId);
    if (!source) return;
    if (button.dataset.action === 'restore-new') {
      this.prepareRestoreConfirmation({ mode: 'new-session', source });
    } else if (button.dataset.action === 'restore-replace') {
      const mappedSessionId = typeof source.mappedSessionId === 'string' && source.mappedSessionId.length > 0 ? source.mappedSessionId : null;
      if (!mappedSessionId) return;
      this.prepareRestoreConfirmation({ mode: 'replace-session', source, sessionId: mappedSessionId });
    }
  }

  prepareRestoreConfirmation({ mode, source, sessionId = null }) {
    if (!this.restoreConfirmation || !this.restoreConfirmCheckbox || !this.restoreConfirmButton || !this.restoreConfirmText) return;
    this.pendingRestore = {
      mode,
      bookmarkFolderId: String(source.bookmarkFolderId),
      title: source.title ? String(source.title) : '(untitled folder)',
      sessionId
    };
    this.restoreConfirmCheckbox.checked = false;
    this.restoreConfirmButton.disabled = true;
    this.restoreConfirmButton.textContent = 'Confirm restore';
    if (mode === 'replace-session') {
      this.restoreConfirmText.textContent = `Destructive replacement: replace logical session ${sessionId} (mapped to bookmark folder "${this.pendingRestore.title}") with the bookmark snapshot? Logical tabs changed since the last successful export may be lost unless backed up.`;
    } else {
      this.restoreConfirmText.textContent = `Create a new logical session from bookmark folder "${this.pendingRestore.title}"? IndexedDB changes made since the last export may be lost, and source bookmark folders on disk are not modified.`;
    }
    this.restoreConfirmation.classList.remove('hidden');
  }

  hideRestoreConfirmation() {
    this.pendingRestore = null;
    if (this.restoreConfirmCheckbox) this.restoreConfirmCheckbox.checked = false;
    if (this.restoreConfirmButton) {
      this.restoreConfirmButton.disabled = true;
      this.restoreConfirmButton.textContent = 'Confirm restore';
    }
    if (this.restoreConfirmation) this.restoreConfirmation.classList.add('hidden');
  }

  async confirmRestore() {
    if (!this.pendingRestore || !this.restoreConfirmCheckbox || !this.restoreConfirmCheckbox.checked) return;
    const pending = { ...this.pendingRestore };
    const message = {
      type: 'RESTORE_SESSION_FROM_BOOKMARKS',
      mode: pending.mode,
      bookmarkFolderId: pending.bookmarkFolderId,
      confirmed: true
    };
    if (pending.mode === 'replace-session') message.sessionId = pending.sessionId;
    if (this.restoreConfirmButton) {
      this.restoreConfirmButton.disabled = true;
      this.restoreConfirmButton.textContent = 'Restoring…';
    }
    const response = await this.sendShadowMessage(message);
    if (!response.ok) {
      let errorMessage = response.error;
      if (response.code === 'CONFIRMATION_REQUIRED') {
        errorMessage = `Confirmation required: ${response.error} Check the confirmation box and confirm again.`;
      } else if (response.code === 'BOOKMARK_FOLDER_ALREADY_BOUND') {
        const source = this.restoreSourcesById.get(String(pending.bookmarkFolderId));
        const mappedSessionId = source && typeof source.mappedSessionId === 'string' && source.mappedSessionId.length > 0
          ? source.mappedSessionId
          : pending.sessionId;
        errorMessage = `This bookmark folder is already bound to ${mappedSessionId ? `session ${mappedSessionId}` : 'another session'}. Restore into the bound session with "Replace mapped session" and explicit confirmation; Options never silently takes over another session binding. (${response.error})`;
      }
      this.showActionError(errorMessage);
      if (this.restoreConfirmCheckbox) this.restoreConfirmCheckbox.checked = false;
      if (this.restoreConfirmButton) {
        this.restoreConfirmButton.disabled = true;
        this.restoreConfirmButton.textContent = 'Confirm restore';
      }
      return;
    }
    this.clearActionError();
    if (response.settings || response.status) this.applyResponse(response, { fallbackEnabled: this.currentEnabled });
    const restoredSessionId = extractRestoredSessionId(response);
    this.showActionNotice(restoredSessionId
      ? `Restore from bookmarks completed for session ${restoredSessionId}.`
      : 'Restore from bookmarks completed.');
    this.hideRestoreConfirmation();
    await this.loadRestoreSources();
  }

  openConflictsPanel() {
    if (!this.conflictsPanel) return;
    this.conflictsPanel.classList.remove('hidden');
    void this.loadConflicts();
  }

  closeConflictsPanel() {
    if (this.conflictsPanel) this.conflictsPanel.classList.add('hidden');
  }

  async loadConflicts() {
    if (!this.conflictsList) return;
    this.clearActionError();
    const response = await this.sendShadowMessage({ type: 'LIST_BOOKMARK_CONFLICTS' });
    if (!response.ok) {
      this.showActionError(response.error);
      this.conflictsList.textContent = `Unable to list bookmark conflicts: ${response.error}`;
      return;
    }
    this.conflicts = Array.isArray(response.conflicts) ? response.conflicts : [];
    this.renderConflicts();
  }

  renderConflicts() {
    const list = this.conflictsList;
    if (!list) return;
    list.textContent = '';
    this.conflictsById = new Map();
    const total = this.conflicts.length;
    if (this.conflictsSummary) {
      this.conflictsSummary.textContent = total === 0
        ? 'No pending bookmark conflicts. Nothing is deleted or overwritten automatically.'
        : `${total} pending bookmark conflict(s). Review each conflict and choose an explicit action; nothing is deleted or overwritten automatically.`;
    }
    if (total === 0) {
      const empty = document.createElement('p');
      empty.className = 'help-text';
      empty.textContent = 'No pending bookmark conflicts.';
      list.appendChild(empty);
      return;
    }
    for (const conflict of this.conflicts.slice(0, SHADOW_CONFLICT_RENDER_LIMIT)) {
      if (!conflict || typeof conflict !== 'object') continue;
      const conflictId = String(conflict.conflictId ?? '');
      if (!conflictId) continue;
      this.conflictsById.set(conflictId, conflict);
      const row = document.createElement('div');
      row.className = 'shadow-conflict-row';
      row.dataset.conflictId = conflictId;
      const header = document.createElement('div');
      header.style.fontWeight = '600';
      header.textContent = `Type: ${conflict.type ?? 'unknown'} · Logical: ${conflict.logicalId ?? 'n/a'} · Bookmark: ${conflict.bookmarkId ?? 'n/a'}`;
      row.appendChild(header);
      const details = document.createElement('div');
      details.className = 'shadow-conflict-details';
      details.textContent = describeShadowConflict(conflict).join('\n');
      row.appendChild(details);
      row.appendChild(this.createConflictActions(conflictId));
      list.appendChild(row);
    }
    if (total > SHADOW_CONFLICT_RENDER_LIMIT) {
      const more = document.createElement('p');
      more.className = 'help-text';
      more.textContent = `Showing first ${SHADOW_CONFLICT_RENDER_LIMIT} of ${total} pending conflicts; resolve or refresh to narrow the list.`;
      list.appendChild(more);
    }
  }

  createConflictActions(conflictId) {
    const container = document.createElement('div');
    container.className = 'shadow-conflict-actions';
    container.dataset.conflictId = conflictId;
    for (const option of SHADOW_CONFLICT_CHOICES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `shadow-inline-button${option.destructive ? ' danger' : ''}`;
      button.dataset.choice = option.choice;
      button.textContent = option.label;
      if (option.choice === 'restore-bookmark') {
        button.title = 'Recreates or updates the bookmark/folder from the local logical state; the bookmark snapshot is overwritten to match IndexedDB.';
      } else if (option.choice === 'dismiss-keep-detached') {
        button.title = 'Keeps the logical state without a bookmark and never exports into a missing bookmark folder.';
      } else {
        button.title = 'Destructive: deletes the local logical tab (or logical session and its mirrored bookmark folder for session-folder conflicts) after explicit confirmation.';
      }
      // Clicks are handled by the delegated handler on the conflict list so re-rendered rows never hold stale closures.
      container.appendChild(button);
    }
    const confirmBox = document.createElement('div');
    confirmBox.className = 'shadow-confirm-box hidden';
    confirmBox.dataset.role = 'delete-confirm-box';
    const confirmText = document.createElement('div');
    confirmText.textContent = 'Destructive confirmation required: delete this local logical tab/session from IndexedDB? For session-folder conflicts the mirrored bookmark folder is also removed when shadow is enabled. This cannot be undone.';
    confirmBox.appendChild(confirmText);
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.role = 'delete-confirm-checkbox';
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode('I understand this permanently deletes the local logical state.'));
    confirmBox.appendChild(label);
    const buttons = document.createElement('div');
    buttons.className = 'shadow-buttons';
    const confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'shadow-inline-button danger';
    confirmButton.dataset.role = 'delete-confirm-button';
    confirmButton.textContent = 'Confirm delete logical';
    confirmButton.disabled = true;
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'shadow-inline-button';
    cancelButton.dataset.role = 'delete-confirm-cancel';
    cancelButton.textContent = 'Cancel';
    buttons.appendChild(confirmButton);
    buttons.appendChild(cancelButton);
    confirmBox.appendChild(buttons);
    container.appendChild(confirmBox);
    return container;
  }

  handleConflictChange(event) {
    // Checkbox state changes are wired per row during render; delegated handling avoids losing listeners after list refreshes.
    const target = event.target;
    if (!target || target.dataset?.role !== 'delete-confirm-checkbox') return;
    const box = target.closest('[data-role="delete-confirm-box"]');
    const button = box?.querySelector('[data-role="delete-confirm-button"]');
    if (button) button.disabled = !target.checked;
  }

  handleConflictClick(event) {
    const target = event.target;
    const button = target && typeof target.closest === 'function' ? target.closest('button') : null;
    if (!button) return;
    const container = button.closest('.shadow-conflict-actions');
    const conflictId = container?.dataset?.conflictId;
    if (!conflictId) return;
    if (button.dataset.role === 'delete-confirm-button') {
      const checkbox = container.querySelector('[data-role="delete-confirm-checkbox"]');
      if (checkbox?.checked) void this.resolveConflict(conflictId, 'delete-logical', true);
      return;
    }
    if (button.dataset.role === 'delete-confirm-cancel') {
      const box = container.querySelector('[data-role="delete-confirm-box"]');
      const checkbox = container.querySelector('[data-role="delete-confirm-checkbox"]');
      const confirm = container.querySelector('[data-role="delete-confirm-button"]');
      if (checkbox) checkbox.checked = false;
      if (confirm) confirm.disabled = true;
      if (box) box.classList.add('hidden');
      return;
    }
    const choice = button.dataset.choice;
    if (!choice) return;
    if (choice === 'delete-logical') {
      // First step: reveal the explicit confirmation checkbox; never send delete-logical without confirmed:true after a second user action.
      const row = button.closest('.shadow-conflict-row');
      const box = row?.querySelector('[data-role="delete-confirm-box"]');
      if (box) {
        box.classList.remove('hidden');
        row.querySelector('[data-role="delete-confirm-checkbox"]')?.focus?.();
      }
      return;
    }
    void this.resolveConflict(conflictId, choice, true);
  }

  setRowBusy(conflictId, busy) {
    const row = this.conflictsList?.querySelector(`.shadow-conflict-row[data-conflict-id="${String(conflictId).replace(/"/g, '\\"')}"]`);
    if (!row) return;
    for (const button of row.querySelectorAll('button')) {
      if (busy) button.disabled = true;
      else if (button.dataset.role === 'delete-confirm-button') {
        const checkbox = row.querySelector('[data-role="delete-confirm-checkbox"]');
        button.disabled = !checkbox?.checked;
      } else {
        button.disabled = false;
      }
    }
  }

  async resolveConflict(conflictId, choice, confirmed = false) {
    if (this.resolvingConflicts.has(conflictId)) return;
    const allowedChoices = new Set(SHADOW_CONFLICT_CHOICES.map(option => option.choice));
    if (!allowedChoices.has(choice)) return;
    if (choice === 'delete-logical' && confirmed !== true) return;
    this.resolvingConflicts.add(conflictId);
    this.setRowBusy(conflictId, true);
    this.clearActionError();
    const response = await this.sendShadowMessage({
      type: 'RESOLVE_BOOKMARK_CONFLICT',
      conflictId,
      choice,
      confirmed: confirmed === true
    });
    this.resolvingConflicts.delete(conflictId);
    if (!response.ok) {
      this.showActionError(response.code === 'CONFIRMATION_REQUIRED'
        ? `Confirmation required: ${response.error}`
        : response.error);
      this.setRowBusy(conflictId, false);
      return;
    }
    if (response.settings || response.status) this.applyResponse(response, { fallbackEnabled: this.currentEnabled });
    // Refresh both the conflict list and background counts after resolution completes.
    await Promise.all([this.loadConflicts(), this.refreshStatus({ suppressError: true })]);
  }
}

const bookmarkShadowController = new BookmarkShadowOptionsController();
window.addEventListener('pagehide', () => bookmarkShadowController.dispose());
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void bookmarkShadowController.init(); }, { once: true });
} else {
  void bookmarkShadowController.init();
}

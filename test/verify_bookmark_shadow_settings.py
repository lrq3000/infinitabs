"""Real Chromium verification for the Smart Bookmark Shadow Options UI and manifest permissions.

Phase 1 (stubbed runtime messages): loads the real `src/options.html` + `src/options.js` from an isolated unpacked
extension copy, installs a `chrome.runtime.sendMessage` spy, and verifies every Options control, clamps, confirmations,
payload shape and error display against the pinned Section 3.5 `{ ok: true, ... }` / `{ ok: false, code, error }` contract.

Phase 2 (real core wiring): loads a generated harness page that instantiates the REAL LogicalStore (IndexedDB),
MutationPipeline, LogicalRepository, BookmarkGateway, BookmarkShadowCoordinator and BookmarkImporter against the real
chrome.bookmarks API in a disposable Chromium profile, then routes the real `options.js` `chrome.runtime.sendMessage`
calls to a dispatcher implementing the exact Section 3.5 handlers over those real core objects. This proves contract
compatibility between Options payloads and coordinator methods end to end.

Artifacts and extension copy are retained under `%TEMP%/opencode/` for inspection; the disposable Chromium profile is
removed after a clean run.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


STUB_INIT_SCRIPT = r"""
(() => {
    const harness = { calls: [], handler: null, installed: false, sources: [], conflicts: [], statusOverrides: {}, restoreResponse: null, resolveResponse: null };
    const state = {
        settings: {
            enabled: true,
            quietDelayMs: 120000,
            maxDelayMs: 600000,
            batchSize: 100,
            externalContentImport: 'unmounted-only',
            externalOrderImport: 'nonconflicting',
            externalDeletePolicy: 'confirm',
            externalLiveChangePolicy: 'never-auto-navigate',
            importManualBookmarksInManagedFolders: true
        }
    };
    harness.state = state;
    harness.sources = [
        { bookmarkFolderId: '10', title: 'Work', childCount: 2, mappedSessionId: 'uuid-mapped-1' },
        { bookmarkFolderId: '11', title: 'Unbound', childCount: 0, mappedSessionId: null }
    ];
    harness.conflicts = [
        {
            conflictId: 'c-content',
            type: 'content',
            logicalId: 'uuid-tab-1',
            bookmarkId: 'bm-1',
            localSnapshot: { title: 'Local title', url: 'https://local.example/' },
            externalSnapshot: { title: 'Bookmark title', url: 'https://bookmark.example/' },
            baseSnapshot: { title: 'Base title', url: 'https://base.example/' },
            status: 'pending'
        },
        {
            conflictId: 'c-dismiss',
            type: 'move',
            logicalId: 'uuid-tab-2',
            bookmarkId: 'bm-2',
            localSnapshot: { node: { logicalId: 'uuid-tab-2', title: 'Local moved tab', url: 'https://moved.example/' } },
            externalSnapshot: { parentId: 'folder-1', index: 3, containerId: 'folder-container' },
            baseSnapshot: { bookmarkId: 'bm-2' },
            status: 'pending'
        },
        {
            conflictId: 'c-delete',
            type: 'delete',
            logicalId: 'uuid-tab-3',
            bookmarkId: 'bm-3',
            localSnapshot: { node: { logicalId: 'uuid-tab-3', title: 'Local delete tab', url: 'https://delete.example/' }, tombstone: { title: 'Local delete tab', url: 'https://delete.example/' } },
            externalSnapshot: { removed: true, removeInfo: { parentId: 'folder-1', index: 1 } },
            baseSnapshot: { bookmarkId: 'bm-3' },
            status: 'pending'
        }
    ];
    harness.makeStatus = (overrides = {}) => ({
        enabled: state.settings.enabled,
        pendingOutboxCount: 0,
        pendingInboxCount: 0,
        unresolvedConflictCount: harness.conflicts.filter(conflict => conflict.status === 'pending').length,
        lastSuccessfulExportAt: null,
        lastError: null,
        missingFolderCount: 0,
        ...(harness.statusOverrides || {}),
        ...overrides
    });
    harness.defaultHandler = async (message) => {
        const clone = value => JSON.parse(JSON.stringify(value));
        switch (message.type) {
            case 'GET_BOOKMARK_SHADOW_STATUS':
                return { ok: true, settings: clone(state.settings), status: harness.makeStatus() };
            case 'SET_BOOKMARK_SHADOW_ENABLED':
                state.settings.enabled = message.enabled === true;
                return { ok: true, settings: clone(state.settings), status: harness.makeStatus() };
            case 'SET_BOOKMARK_SHADOW_SETTINGS':
                state.settings = { ...state.settings, ...(message.settings || {}) };
                return { ok: true, settings: clone(state.settings), status: harness.makeStatus() };
            case 'FLUSH_BOOKMARK_SHADOW':
                return { ok: true, settings: clone(state.settings), status: harness.makeStatus() };
            case 'LIST_BOOKMARK_RESTORE_SOURCES':
                return { ok: true, rootBookmarkId: 'root-1', sources: clone(harness.sources) };
            case 'RESTORE_SESSION_FROM_BOOKMARKS':
                if (harness.restoreResponse) return clone(harness.restoreResponse);
                return {
                    ok: true,
                    result: [{ sessionId: 'new-uuid-42', bookmarkFolderId: message.bookmarkFolderId, nodeCount: 2 }],
                    settings: clone(state.settings),
                    status: harness.makeStatus()
                };
            case 'LIST_BOOKMARK_CONFLICTS':
                return { ok: true, conflicts: clone(harness.conflicts.filter(conflict => conflict.status === 'pending')) };
            case 'RESOLVE_BOOKMARK_CONFLICT':
                if (harness.resolveResponse) return clone(harness.resolveResponse);
                {
                    const target = harness.conflicts.find(conflict => conflict.conflictId === message.conflictId);
                    if (target) target.status = 'resolved';
                    return {
                        ok: true,
                        result: { conflictId: message.conflictId, choice: message.choice, status: 'resolved' },
                        settings: clone(state.settings),
                        status: harness.makeStatus()
                    };
                }
            default:
                return { ok: false, code: 'UNSUPPORTED', error: `Unsupported test message ${message.type}` };
        }
    };
    harness.dispatch = async (message) => {
        harness.calls.push(JSON.parse(JSON.stringify(message)));
        const handler = typeof harness.handler === 'function' ? harness.handler : harness.defaultHandler;
        return await handler(message, harness);
    };
    const wrapper = message => Promise.resolve().then(() => harness.dispatch(message));
    const runtime = window.chrome && window.chrome.runtime;
    if (runtime) {
        try { runtime.sendMessage = wrapper; } catch (error) { /* fall through to defineProperty */ }
        if (runtime.sendMessage !== wrapper) {
            try { Object.defineProperty(runtime, 'sendMessage', { value: wrapper, configurable: true, writable: true }); } catch (error) { /* recorded below */ }
        }
        harness.installed = runtime.sendMessage === wrapper;
    }
    window.__shadowHarness = harness;
})();
"""


E2E_HARNESS_MODULE = r"""
// Test-only harness page module: wires real core services behind the pinned Section 3.5 shadow runtime messages.
(() => {
    const hooks = window.__shadowE2E = {
        ready: false,
        error: null,
        calls: [],
        setSettingsCalls: [],
        resolveCalls: [],
        flushCalls: 0,
        bookmarkCalls: [],
        queued: [],
        pending: 0,
        sendMessageInstalled: false
    };
    const wrapper = message => {
        hooks.calls.push(JSON.parse(JSON.stringify(message)));
        hooks.pending += 1;
        const settle = () => { hooks.pending = Math.max(0, hooks.pending - 1); };
        if (typeof hooks.dispatch === 'function') {
            return Promise.resolve(hooks.dispatch(message)).finally(settle);
        }
        return new Promise(resolve => hooks.queued.push({
            message,
            resolve: value => { settle(); resolve(value); }
        }));
    };
    try { chrome.runtime.sendMessage = wrapper; } catch (error) { /* fall through */ }
    if (chrome.runtime.sendMessage !== wrapper) {
        try { Object.defineProperty(chrome.runtime, 'sendMessage', { value: wrapper, configurable: true, writable: true }); } catch (error) { /* recorded below */ }
    }
    hooks.sendMessageInstalled = chrome.runtime.sendMessage === wrapper;

    (async () => {
        try {
            const [storeMod, pipelineMod, repoMod, gatewayMod, shadowMod, importerMod] = await Promise.all([
                import('./core/logical-store.js'),
                import('./core/mutation-pipeline.js'),
                import('./core/logical-repository.js'),
                import('./core/bookmark-gateway.js'),
                import('./core/bookmark-shadow.js'),
                import('./core/bookmark-importer.js')
            ]);
            // Count real chrome.bookmarks method calls through a Proxy without mutating the extension API object.
            const countedMethods = new Set(['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree']);
            const countedBookmarks = new Proxy(chrome.bookmarks, {
                get(target, property) {
                    const value = Reflect.get(target, property, target);
                    if (typeof value !== 'function') return value;
                    return (...args) => {
                        if (countedMethods.has(property)) hooks.bookmarkCalls.push({ method: property, args: args.length });
                        return value.apply(target, args);
                    };
                }
            });
            const gateway = new gatewayMod.BookmarkGateway({ chrome: { bookmarks: countedBookmarks } });
            const store = new storeMod.LogicalStore({ databaseName: `infinitabs-options-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}` });
            const pipeline = new pipelineMod.MutationPipeline({ store, maxBatchSize: 64 });
            const repo = new repoMod.LogicalRepository({ store, pipeline, cacheSize: 64 });
            await repo.init();
            hooks.store = store;
            hooks.repo = repo;
            hooks.pipeline = pipeline;
            hooks.gateway = gateway;

            // Seed a real bookmark tree: root + Alpha session folder (imported/mapped) + Snapshot session folder (unbound).
            const root = await chrome.bookmarks.create({ parentId: '1', title: 'InfiniTabs Sessions' });
            const alphaFolder = await chrome.bookmarks.create({ parentId: root.id, title: 'Alpha Session' });
            const alphaBookmark = await chrome.bookmarks.create({ parentId: alphaFolder.id, title: 'Alpha page', url: 'https://alpha.example/' });
            const snapshotFolder = await chrome.bookmarks.create({ parentId: root.id, title: 'Snapshot Session' });
            const snapshotBookmark = await chrome.bookmarks.create({ parentId: snapshotFolder.id, title: 'Snapshot page', url: 'https://snapshot.example/' });
            hooks.root = root;
            hooks.alphaFolder = alphaFolder;
            hooks.alphaBookmark = alphaBookmark;
            hooks.snapshotFolder = snapshotFolder;
            hooks.snapshotBookmark = snapshotBookmark;

            const importer = new importerMod.BookmarkImporter({ gateway, domain: repo, shadowStore: store });
            hooks.importer = importer;
            const imported = await importer.importInitialFromBookmarks({
                rootBookmarkId: root.id,
                sessionFolderIds: [alphaFolder.id],
                forceNewSession: true,
                allowTakeover: false
            });
            hooks.alphaImportResult = imported;
            hooks.alphaSessionId = imported[0].sessionId;
            const coordinator = new shadowMod.BookmarkShadowCoordinator({
                gateway,
                domain: repo,
                shadowStore: store,
                settings: shadowMod.mergeBookmarkShadowSettings({})
            });
            hooks.coordinator = coordinator;
            await coordinator.init();
            await chrome.storage.local.set({ bookmarkShadow: coordinator.getSettings() });
            hooks.alphaSessionNodeIds = (await store.getAllByIndex('nodes', 'bySessionId', hooks.alphaSessionId)).map(node => node.logicalId);

            const dispatch = async message => {
                try {
                    switch (message.type) {
                        case 'GET_BOOKMARK_SHADOW_STATUS':
                            return { ok: true, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                        case 'SET_BOOKMARK_SHADOW_ENABLED': {
                            const enabled = message.enabled === true;
                            if (coordinator.getSettings().enabled !== enabled) await coordinator.setEnabled(enabled);
                            await chrome.storage.local.set({ bookmarkShadow: coordinator.getSettings() });
                            return { ok: true, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                        }
                        case 'SET_BOOKMARK_SHADOW_SETTINGS': {
                            const partial = message.settings && typeof message.settings === 'object' ? { ...message.settings } : {};
                            for (const key of ['quietDelayMs', 'maxDelayMs', 'batchSize', 'externalContentImport', 'externalOrderImport', 'externalDeletePolicy', 'externalLiveChangePolicy', 'importManualBookmarksInManagedFolders']) {
                                if (message[key] !== undefined && partial[key] === undefined) partial[key] = message[key];
                            }
                            hooks.setSettingsCalls.push(JSON.parse(JSON.stringify(message)));
                            if (Object.prototype.hasOwnProperty.call(partial, 'enabled')) {
                                const nextEnabled = partial.enabled === true;
                                const currentEnabled = coordinator.getSettings().enabled;
                                const otherPartial = { ...partial };
                                delete otherPartial.enabled;
                                if (Object.keys(otherPartial).length > 0) coordinator.setSettings(otherPartial);
                                if (nextEnabled !== currentEnabled) await coordinator.setEnabled(nextEnabled);
                            } else {
                                coordinator.setSettings(partial);
                            }
                            await chrome.storage.local.set({ bookmarkShadow: coordinator.getSettings() });
                            if (coordinator.getStatus().pendingOutboxCount > 0) coordinator.scheduleFlush();
                            return { ok: true, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                        }
                        case 'FLUSH_BOOKMARK_SHADOW': {
                            hooks.flushCalls += 1;
                            await coordinator.flushNow();
                            return { ok: true, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                        }
                        case 'LIST_BOOKMARK_RESTORE_SOURCES': {
                            const discovered = await importer.discoverRoot({ rootTitle: 'InfiniTabs Sessions' });
                            const rootId = discovered && typeof discovered.rootId === 'string' ? discovered.rootId : null;
                            if (!rootId) return { ok: true, rootBookmarkId: null, sources: [] };
                            const rootChildren = await gateway.getChildren(rootId);
                            const containers = await store.readAll('shadowContainers');
                            const mappedByBookmark = new Map();
                            for (const row of containers) {
                                if (!row || row.status !== 'ok') continue;
                                const key = String(row.bookmarkContainerId);
                                if (!mappedByBookmark.has(key)) mappedByBookmark.set(key, row.containerId);
                            }
                            const sources = [];
                            for (const child of rootChildren) {
                                if (child.url != null) continue;
                                const candidate = mappedByBookmark.get(String(child.id)) ?? null;
                                let mappedSessionId = null;
                                if (candidate && await repo.getSession(candidate)) mappedSessionId = candidate;
                                const children = await gateway.getChildren(child.id);
                                sources.push({
                                    bookmarkFolderId: child.id,
                                    title: child.title ?? '',
                                    childCount: children.length,
                                    mappedSessionId
                                });
                            }
                            return { ok: true, rootBookmarkId: rootId, sources };
                        }
                        case 'RESTORE_SESSION_FROM_BOOKMARKS': {
                            if (message.confirmed !== true) return { ok: false, code: 'CONFIRMATION_REQUIRED', error: 'Restore requires confirmed: true' };
                            const bookmarkFolderId = String(message.bookmarkFolderId ?? '');
                            if (!bookmarkFolderId) return { ok: false, code: 'INVALID_ARGUMENT', error: 'bookmarkFolderId is required' };
                            if (message.mode === 'new-session') {
                                const mappings = await importer.importInitialFromBookmarks({
                                    rootBookmarkId: root.id,
                                    sessionFolderIds: [bookmarkFolderId],
                                    forceNewSession: true,
                                    allowTakeover: false
                                });
                                return { ok: true, result: mappings, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                            }
                            if (message.mode === 'replace-session') {
                                const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
                                if (!sessionId) return { ok: false, code: 'INVALID_ARGUMENT', error: 'sessionId is required for replace-session' };
                                const result = await importer.restoreSession({ sessionId, bookmarkFolderId, confirmed: true, allowTakeover: false });
                                return { ok: true, result, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                            }
                            return { ok: false, code: 'INVALID_ARGUMENT', error: `Unsupported restore mode: ${message.mode}` };
                        }
                        case 'LIST_BOOKMARK_CONFLICTS': {
                            const all = await store.readAll('shadowConflicts');
                            const conflicts = all.filter(conflict => conflict && conflict.status === 'pending')
                                .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
                            return { ok: true, conflicts };
                        }
                        case 'RESOLVE_BOOKMARK_CONFLICT': {
                            hooks.resolveCalls.push(JSON.parse(JSON.stringify(message)));
                            const result = await coordinator.resolveConflict(message.conflictId, message.choice, { confirmed: message.confirmed === true });
                            return { ok: true, result, settings: coordinator.getSettings(), status: await coordinator.refreshStatus() };
                        }
                        default:
                            return { ok: false, code: 'UNKNOWN_MESSAGE', error: `Unsupported message type: ${message.type}` };
                    }
                } catch (error) {
                    return {
                        ok: false,
                        code: error && error.code ? error.code : 'ERROR',
                        error: error instanceof Error ? error.message : String(error)
                    };
                }
            };
            hooks.dispatch = dispatch;
            for (const entry of hooks.queued) entry.resolve(dispatch(entry.message));
            hooks.queued = [];
            hooks.addBookmark = async (parentId, title, url) => chrome.bookmarks.create({ parentId, title, url });
            hooks.addExtraTab = async (sessionId, title, url) => {
                const receipt = await repo.createTab({
                    sessionId,
                    containerId: sessionId,
                    url,
                    title,
                    anchorLogicalId: null,
                    relation: 'after'
                });
                await receipt.materialized;
                return receipt.value.logicalId;
            };
            hooks.insertConflict = async conflict => {
                await store.runTransaction(['shadowConflicts'], 'readwrite', tx => tx.put('shadowConflicts', conflict));
            };
            hooks.ready = true;
        } catch (error) {
            hooks.error = String(error && error.stack || error);
            hooks.ready = true;
        }
    })();
})();
"""


class CheckRecorder:
    """Collects named check results, fails fast with a clear diagnostic and retains a serializable evidence list."""

    def __init__(self):
        self.checks = []
        self.scenarios = []

    def check(self, name, condition, detail=None):
        if not condition:
            suffix = "" if detail is None else f" :: {json.dumps(detail, default=str)}"
            raise AssertionError(f"CHECK FAILED: {name}{suffix}")
        self.checks.append(name)

    def scenario(self, name):
        start = len(self.checks)
        return _ScenarioScope(self, name, start)

    def finish_scenario(self, name, start):
        count = len(self.checks) - start
        self.scenarios.append({"name": name, "checks": count})
        print(f"PASS {name}: {count} checks", flush=True)


class _ScenarioScope:
    def __init__(self, recorder, name, start):
        self.recorder = recorder
        self.name = name
        self.start = start

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self.recorder.finish_scenario(self.name, self.start)
        return False


def wait_for_page_flag(page, expression, label, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if page.evaluate(expression):
            return True
        time.sleep(0.05)
    raise TimeoutError(f"Timed out waiting for {label}")


def wait_for_call(page, predicate_script, label, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if page.evaluate(f"() => window.__shadowHarness.calls.some(call => ({predicate_script}))"):
            return True
        time.sleep(0.04)
    calls = page.evaluate("() => window.__shadowHarness.calls")
    raise TimeoutError(f"Timed out waiting for message call: {label}; captured={json.dumps(calls)}")


def wait_for_ui(page, expression, label, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if page.evaluate(f"() => Boolean({expression})"):
            return True
        time.sleep(0.04)
    raise TimeoutError(f"Timed out waiting for UI condition: {label}")


def settle_e2e(page, timeout=10.0):
    """Wait until all e2e shadow runtime messages have completed and options.js finished applying their response."""
    wait_for_page_flag(page, "() => window.__shadowE2E && window.__shadowE2E.pending === 0", "e2e pending messages settled", timeout=timeout)
    time.sleep(0.12)


def find_chromium_executable(explicit=None):
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    roots = [Path(local_app_data) / "ms-playwright"] if local_app_data else []
    preferred = Path(local_app_data) / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe" if local_app_data else None
    if preferred and preferred.exists():
        return str(preferred)
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def verify_manifest_source(repo_root):
    manifest = json.loads((repo_root / "src" / "manifest.json").read_text(encoding="utf-8"))
    package = json.loads((repo_root / "package.json").read_text(encoding="utf-8"))
    permissions = manifest.get("permissions", [])
    checks = {
        "manifest version matches package version": bool(manifest.get("version")) and manifest.get("version") == package.get("version"),
        "package version is declared": bool(package.get("version")),
        "manifest adds unlimitedStorage permission": "unlimitedStorage" in permissions,
        "manifest keeps bookmarks permission": "bookmarks" in permissions,
        "manifest keeps storage permission": "storage" in permissions,
        "manifest has no nativeMessaging permission": "nativeMessaging" not in permissions,
        "manifest has no idle permission": "idle" not in permissions,
        "manifest keeps options_ui page options.html": manifest.get("options_ui", {}).get("page") == "options.html",
        "manifest options open_in_tab true preserved": manifest.get("options_ui", {}).get("open_in_tab") is True,
        "manifest background service worker unchanged": manifest.get("background") == {"service_worker": "background.js", "type": "module"},
        "options.css was not added on base": not (repo_root / "src" / "options.css").exists(),
    }
    for name, condition in checks.items():
        if not condition:
            raise AssertionError(f"Manifest source check failed: {name}")
    return manifest, checks


def get_extension_id_and_worker(context, profile, extension):
    """Resolve the unpacked extension ID: prefer the live service worker, else read the profile's Secure Preferences entry for our extension path.

    Other concurrent Chromium test runners can delay MV3 service-worker startup; the extension page origin still works once the ID is known.
    """
    deadline = time.monotonic() + 20.0
    prefs_path = profile / "Default" / "Secure Preferences"
    resolved_extension = extension.resolve()
    while time.monotonic() < deadline:
        if context.service_workers:
            worker = context.service_workers[0]
            return urlparse(worker.url).netloc, worker
        if prefs_path.exists():
            try:
                data = json.loads(prefs_path.read_text(encoding="utf-8"))
                settings = data.get("extensions", {}).get("settings", {})
                for extension_id, entry in settings.items():
                    entry_path = entry.get("path")
                    if entry_path and Path(entry_path).resolve() == resolved_extension:
                        return extension_id, None
            except (ValueError, OSError):
                pass
        time.sleep(0.1)
    raise TimeoutError("Timed out resolving unpacked extension ID (service worker and Secure Preferences)")


def make_new_page(context, page_errors, console_errors):
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.on("console", lambda message: console_errors.append(message.text) if message.type == "error" else None)
    return page


def run_stub_phase(context, extension_id, recorder, evidence):
    page_errors = []
    console_errors = []
    page = make_new_page(context, page_errors, console_errors)
    page.add_init_script(STUB_INIT_SCRIPT)
    page.goto(f"chrome-extension://{extension_id}/options.html")
    page.wait_for_selector("#bookmarkShadowEnabled", state="attached")
    installed = page.evaluate("() => Boolean(window.__shadowHarness && window.__shadowHarness.installed)")
    recorder.check("stubbed chrome.runtime.sendMessage installs on real extension options page", installed)
    wait_for_call(page, "call.type === 'GET_BOOKMARK_SHADOW_STATUS'", "initial status request")
    wait_for_ui(page, "document.getElementById('bookmark-shadow-status-enabled').textContent.includes('Enabled')", "initial enabled status text")

    with recorder.scenario("stub-controls-and-defaults"):
        for selector in [
            "#bookmarkShadowEnabled",
            "#bookmark-shadow-quiet-delay-minutes",
            "#bookmark-shadow-max-delay-minutes",
            "#bookmark-shadow-status-enabled",
            "#bookmark-shadow-pending-outbox",
            "#bookmark-shadow-pending-inbox",
            "#bookmark-shadow-unresolved-conflicts",
            "#bookmark-shadow-missing-folders",
            "#bookmark-shadow-last-export",
            "#bookmark-shadow-last-error",
            "#bookmark-shadow-last-error-box",
            "#bookmark-shadow-action-error",
            "#bookmark-shadow-action-notice",
            "#bookmark-shadow-refresh",
            "#bookmark-shadow-sync-now",
            "#bookmark-shadow-restore-open",
            "#bookmark-shadow-resolve-conflicts",
            "#bookmark-shadow-conflict-badge",
            "#bookmark-shadow-restore-panel",
            "#bookmark-shadow-conflicts-panel",
            "#bookmark-shadow-policies"
        ]:
            recorder.check(f"control exists {selector}", page.locator(selector).count() == 1)
        recorder.check("enabled checkbox default checked", page.locator("#bookmarkShadowEnabled").is_checked())
        recorder.check("quiet delay default minutes is 2", page.locator("#bookmark-shadow-quiet-delay-minutes").input_value() == "2")
        recorder.check("max delay default minutes is 10", page.locator("#bookmark-shadow-max-delay-minutes").input_value() == "10")
        recorder.check("restore panel initially hidden", page.locator("#bookmark-shadow-restore-panel").evaluate("el => el.classList.contains('hidden')"))
        recorder.check("conflicts panel initially hidden", page.locator("#bookmark-shadow-conflicts-panel").evaluate("el => el.classList.contains('hidden')"))
        policy_text = page.locator("#bookmark-shadow-policies").inner_text()
        for policy in [
            "externalContentImport: 'unmounted-only'",
            "externalOrderImport: 'nonconflicting'",
            "externalDeletePolicy: 'confirm'",
            "externalLiveChangePolicy: 'never-auto-navigate'",
            "importManualBookmarksInManagedFolders: true"
        ]:
            recorder.check(f"read-only policy summary displays {policy}", policy in policy_text)
        recorder.check("policy list has no editable selects", page.locator("#bookmark-shadow-policies select, #bookmark-shadow-policies input").count() == 0)
        recorder.check("legacy options preserved: confirm delete checkbox", page.locator("#confirm-delete-checkbox").count() == 1)
        recorder.check("legacy options preserved: history size input", page.locator("#history-size-input").count() == 1)
        recorder.check("legacy options preserved: hotkeys root", page.locator("#hotkeys-settings").count() == 1)
        recorder.check("legacy options preserved: mru recovery checkbox", page.locator("#mru-recovery-checkbox").count() == 1)

    with recorder.scenario("stub-enable-toggle-and-nonblocking-disable-notice"):
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        page.locator("#bookmarkShadowEnabled").uncheck()
        wait_for_call(page, "call.type === 'SET_BOOKMARK_SHADOW_ENABLED' && call.enabled === false", "disable message")
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-disabled-notice').classList.contains('hidden')", "disable notice visible")
        notice = page.locator("#bookmark-shadow-disabled-notice").inner_text()
        recorder.check("disable notice mentions stale snapshot", "stale snapshot" in notice)
        recorder.check("disable notice mentions IndexedDB authoritative", "IndexedDB remains authoritative" in notice)
        recorder.check("disable notice mentions coalesced outbox while disabled", "coalesced locally while disabled" in notice)
        recorder.check("disable notice mentions export on re-enable", "exported when you re-enable" in notice)
        enabled_text = page.locator("#bookmark-shadow-status-enabled").inner_text()
        recorder.check("status text shows disabled stale snapshot wording", "Disabled" in enabled_text and "stale snapshot" in enabled_text)
        recorder.check("sync button disabled when shadow disabled", page.locator("#bookmark-shadow-sync-now").is_disabled())
        recorder.check("sync disabled tooltip explains queued export on re-enable", "exported when re-enabled" in (page.locator("#bookmark-shadow-sync-now").get_attribute("title") or ""))
        # Refresh status while disabled: background still reports enabled false; checkbox must never silently re-enable.
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        page.locator("#bookmark-shadow-refresh").click()
        wait_for_call(page, "call.type === 'GET_BOOKMARK_SHADOW_STATUS'", "refresh while disabled")
        time.sleep(0.08)
        recorder.check("checkbox stays unchecked after refresh while disabled", not page.locator("#bookmarkShadowEnabled").is_checked())
        recorder.check("disabled notice stays visible after refresh", not page.locator("#bookmark-shadow-disabled-notice").evaluate("el => el.classList.contains('hidden')"))
        recorder.check("sync button remains disabled after refresh", page.locator("#bookmark-shadow-sync-now").is_disabled())
        # Re-enable sends boolean true and hides notice / re-enables sync.
        page.locator("#bookmarkShadowEnabled").check()
        wait_for_call(page, "call.type === 'SET_BOOKMARK_SHADOW_ENABLED' && call.enabled === true", "enable message")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-disabled-notice').classList.contains('hidden')", "disable notice hidden after enable")
        recorder.check("sync button enabled again when shadow enabled", not page.locator("#bookmark-shadow-sync-now").is_disabled())
        enabled_call = page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'SET_BOOKMARK_SHADOW_ENABLED').pop()")
        recorder.check("SET_BOOKMARK_SHADOW_ENABLED payload exact", enabled_call == {"type": "SET_BOOKMARK_SHADOW_ENABLED", "enabled": True}, enabled_call)

    with recorder.scenario("stub-delay-clamping-and-minute-conversion"):
        quiet = page.locator("#bookmark-shadow-quiet-delay-minutes")
        max_input = page.locator("#bookmark-shadow-max-delay-minutes")

        def set_delay(locator, value):
            page.evaluate("() => { window.__shadowHarness.calls = []; }")
            locator.fill(value)
            locator.evaluate("el => el.blur()")
            wait_for_call(page, "call.type === 'SET_BOOKMARK_SHADOW_SETTINGS'", f"settings message for {value}")
            time.sleep(0.06)
            return page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'SET_BOOKMARK_SHADOW_SETTINGS').pop()")

        quiet.fill("2")
        quiet.evaluate("el => el.blur()")
        time.sleep(0.05)
        call = set_delay(quiet, "0.1")
        recorder.check("quiet below 0.25 clamps to 0.25 minutes", quiet.input_value() == "0.25", quiet.input_value())
        recorder.check("quiet 0.1 clamps to 15000 ms payload", call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 15000, "maxDelayMs": 600000}}, call)

        quiet.fill("2")
        quiet.evaluate("el => el.blur()")
        time.sleep(0.05)
        call = set_delay(quiet, "0.5")
        recorder.check("quiet 0.5 minutes converts to 30000 ms", call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 30000, "maxDelayMs": 600000}}, call)
        recorder.check("quiet 0.5 input formatted 0.5", quiet.input_value() == "0.5")

        quiet.fill("2")
        quiet.evaluate("el => el.blur()")
        time.sleep(0.05)
        call = set_delay(quiet, "75")
        recorder.check("quiet above 60 clamps to 60 minutes", quiet.input_value() == "60", quiet.input_value())
        recorder.check("quiet 75 clamps to 3600000 ms", call["settings"]["quietDelayMs"] == 3600000, call)

        # After quiet 75 clamped to 60, max was also clamped up to 60 (3600000): verify the paired inputs reflect that.
        recorder.check("max input rounds up to quiet when quiet exceeded previous max", max_input.input_value() == "60", max_input.input_value())

        # Max delay has no arbitrary upper cap as long as it is finite and >= quiet delay (quiet stays 60 minutes here).
        call = set_delay(max_input, "9999")
        recorder.check("max 9999 minutes stays finite at 9999 minutes", max_input.input_value() == "9999", max_input.input_value())
        recorder.check("max 9999 sends finite 599940000 ms", call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 3600000, "maxDelayMs": 599940000}}, call)

        # Non-finite numeric input falls back to previous valid finite value and sends no Infinity.
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        max_input.evaluate("el => { el.value = '1e999'; el.dispatchEvent(new Event('blur')); }")
        time.sleep(0.08)
        recorder.check("non-finite max input restores previous valid value", max_input.input_value() == "9999", max_input.input_value())
        non_finite = page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'SET_BOOKMARK_SHADOW_SETTINGS' && (!Number.isFinite(call.settings.quietDelayMs) || !Number.isFinite(call.settings.maxDelayMs)))")
        recorder.check("no Infinity/NaN delay payload sent", len(non_finite) == 0, non_finite)

        # Max below quiet clamps up to the current quiet delay (60 min here).
        call = set_delay(max_input, "1")
        recorder.check("max below quiet clamps up to quiet delay minutes", max_input.input_value() == "60", max_input.input_value())
        recorder.check("max 1 with quiet 60 sends 3600000/3600000", call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 3600000, "maxDelayMs": 3600000}}, call)

        # Lower quiet to 5, then max below quiet clamps up to 5.
        quiet.fill("5")
        quiet.evaluate("el => el.blur()")
        wait_for_call(page, "call.type === 'SET_BOOKMARK_SHADOW_SETTINGS' && call.settings.quietDelayMs === 300000 && call.settings.maxDelayMs === 3600000", "quiet 5 min with max 60")
        call = set_delay(max_input, "1")
        recorder.check("max below quiet 5 clamps to 5 minutes", max_input.input_value() == "5", max_input.input_value())
        recorder.check("max 1 with quiet 5 sends 300000/300000", call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 300000, "maxDelayMs": 300000}}, call)

        # Invalid/blank numeric input falls back to previous valid value and never sends NaN.
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        quiet.evaluate("el => { el.value = ''; el.dispatchEvent(new Event('blur')); }")
        time.sleep(0.08)
        recorder.check("blank quiet input restores previous valid value", quiet.input_value() == "5", quiet.input_value())
        invalid_calls = page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'SET_BOOKMARK_SHADOW_SETTINGS' && (typeof call.settings.quietDelayMs !== 'number' || typeof call.settings.maxDelayMs !== 'number'))")
        recorder.check("no non-finite settings payloads sent", len(invalid_calls) == 0, invalid_calls)

    with recorder.scenario("stub-sync-now-status-and-errors"):
        page.evaluate("""() => {
            window.__shadowHarness.statusOverrides = {
                pendingOutboxCount: 7,
                pendingInboxCount: 3,
                unresolvedConflictCount: 2,
                lastSuccessfulExportAt: 1700000000000,
                lastError: 'disk full while exporting',
                missingFolderCount: 4
            };
            window.__shadowHarness.calls = [];
        }""")
        page.locator("#bookmark-shadow-sync-now").click()
        wait_for_call(page, "call.type === 'FLUSH_BOOKMARK_SHADOW'", "flush message")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-pending-outbox').textContent === '7'", "pending outbox 7")
        recorder.check("pendingOutboxCount displayed", page.locator("#bookmark-shadow-pending-outbox").inner_text() == "7")
        recorder.check("pendingInboxCount displayed", page.locator("#bookmark-shadow-pending-inbox").inner_text() == "3")
        recorder.check("unresolvedConflictCount displayed", page.locator("#bookmark-shadow-unresolved-conflicts").inner_text() == "2")
        recorder.check("missingFolderCount displayed", page.locator("#bookmark-shadow-missing-folders").inner_text() == "4")
        last_export = page.locator("#bookmark-shadow-last-export").inner_text()
        recorder.check("lastSuccessfulExportAt formatted as local time (not Never)", last_export != "Never" and len(last_export) > 3, last_export)
        last_error_box_text = page.locator("#bookmark-shadow-last-error-box").inner_text()
        recorder.check("lastError visible in error box", "disk full while exporting" in last_error_box_text and not page.locator("#bookmark-shadow-last-error-box").evaluate("el => el.classList.contains('hidden')"))
        recorder.check("lastError displayed in status grid", "disk full while exporting" in page.locator("#bookmark-shadow-last-error").inner_text())
        badge = page.locator("#bookmark-shadow-conflict-badge")
        recorder.check("conflict count badge visible with 2", badge.inner_text() == "2" and not badge.evaluate("el => el.classList.contains('hidden')"))

        # Prevent double submit while a flush is in flight.
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.statusOverrides = {};
            window.__shadowHarness.handler = async (message, h) => {
                if (message.type === 'FLUSH_BOOKMARK_SHADOW') {
                    await new Promise(resolve => { h.releaseFlush = resolve; });
                }
                return await h.defaultHandler(message, h);
            };
        }""")
        page.locator("#bookmark-shadow-sync-now").click()
        wait_for_call(page, "call.type === 'FLUSH_BOOKMARK_SHADOW'", "gated flush call")
        recorder.check("sync button disabled while flush running", page.locator("#bookmark-shadow-sync-now").is_disabled())
        page.evaluate("() => document.getElementById('bookmark-shadow-sync-now').click()")
        time.sleep(0.08)
        flush_count = page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'FLUSH_BOOKMARK_SHADOW').length")
        recorder.check("second click during in-flight flush sends no duplicate FLUSH", flush_count == 1, flush_count)
        page.evaluate("() => window.__shadowHarness.releaseFlush()")
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-sync-now').disabled", "sync button re-enabled after flush")

        # ok:false response displays error and re-enables controls; no unhandled rejection.
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.handler = async (message, h) => {
                if (message.type === 'FLUSH_BOOKMARK_SHADOW') return { ok: false, code: 'FLUSH_FAILED', error: 'Simulated flush failure' };
                return await h.defaultHandler(message, h);
            };
        }""")
        page.locator("#bookmark-shadow-sync-now").click()
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-error').textContent.includes('Simulated flush failure')", "flush error displayed")
        recorder.check("ok:false FLUSH error shown in action error box", not page.locator("#bookmark-shadow-action-error").evaluate("el => el.classList.contains('hidden')"))
        recorder.check("sync button re-enabled after ok:false flush", not page.locator("#bookmark-shadow-sync-now").is_disabled())
        page.evaluate("() => { window.__shadowHarness.handler = null; }")

    with recorder.scenario("stub-restore-dialog-confirmations-and-errors"):
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        page.locator("#bookmark-shadow-restore-open").click()
        wait_for_call(page, "call.type === 'LIST_BOOKMARK_RESTORE_SOURCES'", "list restore sources")
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-restore-sources .shadow-source-row').length === 2", "restore source rows")
        recorder.check("restore sources call payload empty object", page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'LIST_BOOKMARK_RESTORE_SOURCES')") == {"type": "LIST_BOOKMARK_RESTORE_SOURCES"})
        work_row = page.locator('#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="10"]')
        unbound_row = page.locator('#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="11"]')
        work_text = work_row.inner_text()
        recorder.check("source displays title, child count and mapped session", "Work" in work_text and "2 top-level item(s)" in work_text and "uuid-mapped-1" in work_text, work_text)
        recorder.check("unbound source displays not bound text", "Not bound" in unbound_row.inner_text(), unbound_row.inner_text())
        recorder.check("replace button enabled for mapped session", not work_row.locator('button[data-action="restore-replace"]').is_disabled())
        recorder.check("replace button disabled for unbound folder", unbound_row.locator('button[data-action="restore-replace"]').is_disabled())
        recorder.check("opening restore dialog does not auto-send restore", page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS').length") == 0)

        # Flow 1: new session requires explicit confirmation checkbox.
        work_row.locator('button[data-action="restore-new"]').click()
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-restore-confirmation').classList.contains('hidden')", "restore confirmation visible")
        recorder.check("restore confirmation button disabled before checkbox", page.locator("#bookmark-shadow-restore-confirm-button").is_disabled())
        recorder.check("still no restore message before confirmation", page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS').length") == 0)
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        recorder.check("restore confirmation button enabled after checkbox", not page.locator("#bookmark-shadow-restore-confirm-button").is_disabled())
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_call(page, "call.type === 'RESTORE_SESSION_FROM_BOOKMARKS' && call.mode === 'new-session'", "new-session restore message")
        restore_call = page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS')")
        recorder.check("new-session restore payload exact", restore_call == {"type": "RESTORE_SESSION_FROM_BOOKMARKS", "mode": "new-session", "bookmarkFolderId": "10", "confirmed": True}, restore_call)
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-notice').textContent.includes('new-uuid-42')", "new session success notice")
        recorder.check("success notice identifies created session id", "new-uuid-42" in page.locator("#bookmark-shadow-action-notice").inner_text())
        recorder.check("confirmation hidden after successful restore", page.locator("#bookmark-shadow-restore-confirmation").evaluate("el => el.classList.contains('hidden')"))
        # Wait for automatic source reload to finish before next flow.
        time.sleep(0.12)

        # Flow 2: replace mapped session payload.
        work_row = page.locator('#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="10"]')
        page.evaluate("() => { window.__shadowHarness.calls = []; window.__shadowHarness.restoreResponse = { ok: true, result: { sessionId: 'uuid-mapped-1', bookmarkFolderId: '10', nodeCount: 3 } }; }")
        work_row.locator('button[data-action="restore-replace"]').click()
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-restore-confirmation').classList.contains('hidden')", "replace confirmation visible")
        replace_text = page.locator("#bookmark-shadow-restore-confirm-text").inner_text()
        recorder.check("replace confirmation explains destructive replacement and session id", "Destructive replacement" in replace_text and "uuid-mapped-1" in replace_text)
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_call(page, "call.type === 'RESTORE_SESSION_FROM_BOOKMARKS' && call.mode === 'replace-session'", "replace-session restore message")
        replace_call = page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS')")
        recorder.check("replace-session payload exact", replace_call == {"type": "RESTORE_SESSION_FROM_BOOKMARKS", "mode": "replace-session", "bookmarkFolderId": "10", "sessionId": "uuid-mapped-1", "confirmed": True}, replace_call)
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-notice').textContent.includes('uuid-mapped-1')", "replace success notice")
        recorder.check("replace success notice names replaced session", "uuid-mapped-1" in page.locator("#bookmark-shadow-action-notice").inner_text())
        page.evaluate("() => { window.__shadowHarness.restoreResponse = null; }")

        # Flow 3: BOOKMARK_FOLDER_ALREADY_BOUND error is displayed clearly with guidance.
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.handler = async (message, h) => {
                if (message.type === 'RESTORE_SESSION_FROM_BOOKMARKS') {
                    return { ok: false, code: 'BOOKMARK_FOLDER_ALREADY_BOUND', error: 'Bookmark folder 10 is already bound to session uuid-mapped-1' };
                }
                return await h.defaultHandler(message, h);
            };
        }""")
        work_row = page.locator('#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="10"]')
        work_row.locator('button[data-action="restore-new"]').click()
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-error').textContent.includes('already bound')", "already-bound error displayed")
        error_text = page.locator("#bookmark-shadow-action-error").inner_text()
        recorder.check("BOOKMARK_FOLDER_ALREADY_BOUND error mentions bound session", "uuid-mapped-1" in error_text)
        recorder.check("BOOKMARK_FOLDER_ALREADY_BOUND error suggests replace mapped session", "Replace mapped session" in error_text)
        recorder.check("error case never silently sends allowTakeover", page.evaluate("() => window.__shadowHarness.calls.some(call => call.allowTakeover === true)") is False)
        recorder.check("confirmation checkbox reset after failed restore", not page.locator("#bookmark-shadow-restore-confirm-checkbox").is_checked())

        # Flow 4: CONFIRMATION_REQUIRED code is explained instead of swallowed.
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.handler = async (message, h) => {
                if (message.type === 'RESTORE_SESSION_FROM_BOOKMARKS') {
                    return { ok: false, code: 'CONFIRMATION_REQUIRED', error: 'confirmed must be true' };
                }
                return await h.defaultHandler(message, h);
            };
        }""")
        unbound_row = page.locator('#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="11"]')
        unbound_row.locator('button[data-action="restore-new"]').click()
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-error').textContent.includes('Confirmation required')", "confirmation-required error displayed")
        recorder.check("CONFIRMATION_REQUIRED error prompts confirmation again", "Check the confirmation box" in page.locator("#bookmark-shadow-action-error").inner_text())
        page.evaluate("() => { window.__shadowHarness.handler = null; }")
        page.locator("#bookmark-shadow-restore-close").click()
        recorder.check("restore panel closes cleanly", page.locator("#bookmark-shadow-restore-panel").evaluate("el => el.classList.contains('hidden')"))

    with recorder.scenario("stub-conflict-list-valid-choices-and-delete-confirmation"):
        page.evaluate("() => { window.__shadowHarness.calls = []; window.__shadowHarness.conflicts.forEach(c => c.status = 'pending'); }")
        page.locator("#bookmark-shadow-resolve-conflicts").click()
        wait_for_call(page, "call.type === 'LIST_BOOKMARK_CONFLICTS'", "list conflicts")
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 3", "three conflict rows")
        rows = page.locator("#bookmark-shadow-conflicts-list .shadow-conflict-row")
        content_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="c-content"]')
        move_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="c-dismiss"]')
        delete_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="c-delete"]')
        content_text = content_row.inner_text()
        recorder.check("content conflict row displays type, logical id, bookmark id", "Type: content" in content_text and "uuid-tab-1" in content_text and "bm-1" in content_text, content_text)
        recorder.check("content conflict row displays local vs bookmark titles and urls", "Local title" in content_text and "https://local.example/" in content_text and "Bookmark title" in content_text and "https://bookmark.example/" in content_text, content_text)
        recorder.check("move conflict row displays local title and external position", "Local moved tab" in move_row.inner_text() and "folder-1" in move_row.inner_text() and "index=3" in move_row.inner_text())
        recorder.check("delete conflict row displays removed externally and local tab", "removed externally" in delete_row.inner_text() and "Local delete tab" in delete_row.inner_text())
        for row in [content_row, move_row, delete_row]:
            recorder.check("each conflict row exposes exactly three coordinator choices",
                           row.locator('button[data-choice]').count() == 3
                           and row.locator('button[data-choice="restore-bookmark"]').count() == 1
                           and row.locator('button[data-choice="dismiss-keep-detached"]').count() == 1
                           and row.locator('button[data-choice="delete-logical"]').count() == 1)
        delete_button = delete_row.locator('button[data-choice="delete-logical"]')
        recorder.check("delete-logical label indicates destructive confirmation", "Delete local logical tab/session" in delete_button.inner_text())
        restore_label = content_row.locator('button[data-choice="restore-bookmark"]').inner_text()
        recorder.check("restore-bookmark label accurately states IndexedDB wins and bookmark restored", "Restore bookmark from IndexedDB (local state wins)" in restore_label, restore_label)
        dismiss_label = content_row.locator('button[data-choice="dismiss-keep-detached"]').inner_text()
        recorder.check("dismiss-keep-detached label accurately states keep local only/detach bookmark", "Keep local only (detach bookmark)" in dismiss_label, dismiss_label)

        # Gated restore-bookmark: prove row buttons disable during resolution and duplicate clicks are ignored.
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.handler = async (message, h) => {
                if (message.type === 'RESOLVE_BOOKMARK_CONFLICT') {
                    await new Promise(resolve => { h.releaseResolve = resolve; });
                }
                return await h.defaultHandler(message, h);
            };
        }""")
        content_row.locator('button[data-choice="restore-bookmark"]').click()
        wait_for_call(page, "call.type === 'RESOLVE_BOOKMARK_CONFLICT' && call.conflictId === 'c-content'", "restore-bookmark resolve call")
        restore_call = page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'RESOLVE_BOOKMARK_CONFLICT')")
        recorder.check("restore-bookmark payload exact", restore_call == {"type": "RESOLVE_BOOKMARK_CONFLICT", "conflictId": "c-content", "choice": "restore-bookmark", "confirmed": True}, restore_call)
        recorder.check("all row buttons disabled while resolving", page.evaluate("() => [...document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id=\"c-content\"] button')].every(button => button.disabled)"))
        page.evaluate("() => document.querySelector('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id=\"c-content\"] button[data-choice=\"dismiss-keep-detached\"]').click()")
        time.sleep(0.08)
        resolve_count = page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'RESOLVE_BOOKMARK_CONFLICT').length")
        recorder.check("in-flight conflict row ignores duplicate clicks", resolve_count == 1, resolve_count)
        page.evaluate("() => window.__shadowHarness.releaseResolve()")
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 2", "list refreshed after restore-bookmark resolve")
        page.evaluate("() => { window.__shadowHarness.handler = null; }")

        # dismiss-keep-detached sends exact choice.
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        move_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="c-dismiss"]')
        move_row.locator('button[data-choice="dismiss-keep-detached"]').click()
        wait_for_call(page, "call.type === 'RESOLVE_BOOKMARK_CONFLICT' && call.conflictId === 'c-dismiss'", "dismiss resolve call")
        dismiss_call = page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'RESOLVE_BOOKMARK_CONFLICT')")
        recorder.check("dismiss-keep-detached payload exact", dismiss_call == {"type": "RESOLVE_BOOKMARK_CONFLICT", "conflictId": "c-dismiss", "choice": "dismiss-keep-detached", "confirmed": True}, dismiss_call)
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 1", "one conflict left after dismiss")

        # delete-logical requires two-step confirmation and never sends until confirmed checkbox + confirm click.
        page.evaluate("() => { window.__shadowHarness.calls = []; }")
        delete_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="c-delete"]')
        delete_row.locator('button[data-choice="delete-logical"]').click()
        wait_for_ui(page, "!document.querySelector('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id=\"c-delete\"] [data-role=\"delete-confirm-box\"]').classList.contains('hidden')", "delete confirm box visible")
        time.sleep(0.08)
        recorder.check("delete-logical first click sends no message", page.evaluate("() => window.__shadowHarness.calls.filter(call => call.type === 'RESOLVE_BOOKMARK_CONFLICT').length") == 0)
        confirm_button = delete_row.locator('[data-role="delete-confirm-button"]')
        confirm_checkbox = delete_row.locator('[data-role="delete-confirm-checkbox"]')
        recorder.check("delete confirm button disabled until checkbox checked", confirm_button.is_disabled())
        confirm_checkbox.check()
        recorder.check("delete confirm button enabled after checkbox", not confirm_button.is_disabled())
        confirm_button.click()
        wait_for_call(page, "call.type === 'RESOLVE_BOOKMARK_CONFLICT' && call.conflictId === 'c-delete'", "delete-logical resolve call")
        delete_call = page.evaluate("() => window.__shadowHarness.calls.find(call => call.type === 'RESOLVE_BOOKMARK_CONFLICT')")
        recorder.check("delete-logical payload exact with confirmed true", delete_call == {"type": "RESOLVE_BOOKMARK_CONFLICT", "conflictId": "c-delete", "choice": "delete-logical", "confirmed": True}, delete_call)
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 0", "no conflicts left")
        recorder.check("empty conflict list message shown", "No pending bookmark conflicts" in page.locator("#bookmark-shadow-conflicts-list").inner_text())
        all_calls = page.evaluate("() => window.__shadowHarness.calls")
        recorder.check("never sends delete-logical without confirmed true", all(call.get("confirmed") is True for call in all_calls if call.get("type") == "RESOLVE_BOOKMARK_CONFLICT" and call.get("choice") == "delete-logical"))

    with recorder.scenario("stub-refresh-status-and-error-box-clearing"):
        page.evaluate("""() => {
            window.__shadowHarness.calls = [];
            window.__shadowHarness.statusOverrides = { lastError: null, unresolvedConflictCount: 0 };
            window.__shadowHarness.conflicts = [];
        }""")
        page.locator("#bookmark-shadow-refresh").click()
        wait_for_call(page, "call.type === 'GET_BOOKMARK_SHADOW_STATUS'", "refresh status message")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-last-error').textContent === 'None'", "last error cleared")
        recorder.check("last error box hidden when lastError null", page.locator("#bookmark-shadow-last-error-box").evaluate("el => el.classList.contains('hidden')"))
        recorder.check("conflict badge hidden when unresolvedConflictCount 0", page.locator("#bookmark-shadow-conflict-badge").evaluate("el => el.classList.contains('hidden')"))
        page.locator("#bookmark-shadow-conflicts-close").click()
        recorder.check("conflicts panel closes cleanly", page.locator("#bookmark-shadow-conflicts-panel").evaluate("el => el.classList.contains('hidden')"))

    recorder.check("stub phase produced no uncaught page errors", len(page_errors) == 0, page_errors)
    evidence["stub_page_errors"] = page_errors
    evidence["stub_console_errors"] = console_errors
    page.screenshot(path=str(evidence["_artifacts"] / "options-stub.png"), full_page=True)
    page.close()


def run_e2e_phase(context, extension_id, recorder, evidence):
    page_errors = []
    console_errors = []
    page = make_new_page(context, page_errors, console_errors)
    page.goto(f"chrome-extension://{extension_id}/shadow-e2e.html")
    wait_for_page_flag(page, "() => Boolean(window.__shadowE2E && window.__shadowE2E.ready)", "e2e harness ready", timeout=25.0)
    harness_error = page.evaluate("() => window.__shadowE2E.error")
    recorder.check("real core e2e harness initialized", harness_error is None, harness_error)
    recorder.check("e2e chrome.runtime.sendMessage wrapper installed", page.evaluate("() => window.__shadowE2E.sendMessageInstalled") is True)
    page.wait_for_selector("#bookmarkShadowEnabled", state="attached")
    wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'GET_BOOKMARK_SHADOW_STATUS')", "e2e initial status request")
    settle_e2e(page)

    with recorder.scenario("e2e-status-and-real-coordinator-settings"):
        recorder.check("options status enabled text reflects real coordinator", "Enabled" in page.locator("#bookmark-shadow-status-enabled").inner_text())
        recorder.check("options pending outbox reflects real coordinator 0", page.locator("#bookmark-shadow-pending-outbox").inner_text() == "0")
        recorder.check("options unresolved conflicts reflects real coordinator 0", page.locator("#bookmark-shadow-unresolved-conflicts").inner_text() == "0")
        recorder.check("options last export initial Never", page.locator("#bookmark-shadow-last-export").inner_text() == "Never")
        recorder.check("options last error initial None", page.locator("#bookmark-shadow-last-error").inner_text() == "None")
        initial_settings = page.evaluate("async () => (await chrome.storage.local.get('bookmarkShadow')).bookmarkShadow")
        recorder.check("real coordinator default settings persisted to chrome.storage.local", initial_settings.get("enabled") is True and initial_settings.get("quietDelayMs") == 120000 and initial_settings.get("maxDelayMs") == 600000, initial_settings)

        # Quiet delay 0.5 -> real coordinator accepts, persists 30000 ms.
        quiet = page.locator("#bookmark-shadow-quiet-delay-minutes")
        max_input = page.locator("#bookmark-shadow-max-delay-minutes")
        page.evaluate("() => { window.__shadowE2E.setSettingsCalls = []; }")
        quiet.fill("0.5")
        quiet.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.setSettingsCalls.length > 0", "e2e quiet settings call")
        time.sleep(0.12)
        stored = page.evaluate("async () => (await chrome.storage.local.get('bookmarkShadow')).bookmarkShadow")
        live = page.evaluate("() => window.__shadowE2E.coordinator.getSettings()")
        recorder.check("real coordinator persisted quietDelayMs 30000 from 0.5 minutes", stored.get("quietDelayMs") == 30000 and live.get("quietDelayMs") == 30000, {"stored": stored, "live": live})
        settings_call = page.evaluate("() => window.__shadowE2E.setSettingsCalls[0]")
        recorder.check("options sent only valid finite delay fields", settings_call == {"type": "SET_BOOKMARK_SHADOW_SETTINGS", "settings": {"quietDelayMs": 30000, "maxDelayMs": 600000}}, settings_call)

        # Quiet 5 then max 1 -> real coordinator receives 300000/300000 and validates without TypeError.
        quiet.fill("5")
        quiet.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().quietDelayMs === 300000", "e2e quiet 5 persisted")
        max_input.fill("1")
        max_input.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().maxDelayMs === 300000", "e2e max clamped to quiet persisted")
        live = page.evaluate("() => window.__shadowE2E.coordinator.getSettings()")
        recorder.check("real max delay clamped >= quiet delay", live.get("maxDelayMs") == 300000 and max_input.input_value() == "5", live)
        recorder.check("all policy settings remain valid defaults after delay updates",
                       live.get("externalContentImport") == "unmounted-only" and live.get("externalOrderImport") == "nonconflicting"
                       and live.get("externalDeletePolicy") == "confirm" and live.get("externalLiveChangePolicy") == "never-auto-navigate"
                       and live.get("importManualBookmarksInManagedFolders") is True, live)
        # Restore default quiet/max for readability via UI.
        quiet.fill("2")
        quiet.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().quietDelayMs === 120000", "e2e quiet restored to 2")
        max_input.fill("10")
        max_input.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().maxDelayMs === 600000", "e2e max restored to 10")
        settle_e2e(page)

    with recorder.scenario("e2e-enable-toggle-disable-zero-bookmark-calls"):
        page.evaluate("() => { window.__shadowE2E.bookmarkCalls.length = 0; window.__shadowE2E.calls = []; }")
        page.locator("#bookmarkShadowEnabled").uncheck()
        wait_for_page_flag(page, "async () => (await chrome.storage.local.get('bookmarkShadow')).bookmarkShadow.enabled === false", "e2e disabled persisted")
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-disabled-notice').classList.contains('hidden')", "e2e disable notice visible")
        settle_e2e(page)
        recorder.check("real coordinator reports disabled after checkbox toggle", page.evaluate("() => window.__shadowE2E.coordinator.getSettings().enabled") is False)
        recorder.check("sync button disabled in real e2e disabled state", page.locator("#bookmark-shadow-sync-now").is_disabled())
        recorder.check("disabled notice shown in real e2e", "stale snapshot" in page.locator("#bookmark-shadow-disabled-notice").inner_text())
        # While disabled: refresh and delay settings changes must make zero bookmark API calls.
        page.evaluate("() => { window.__shadowE2E.bookmarkCalls.length = 0; }")
        page.locator("#bookmark-shadow-refresh").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.filter(call => call.type === 'GET_BOOKMARK_SHADOW_STATUS').length >= 1", "e2e refresh while disabled")
        settle_e2e(page)
        quiet = page.locator("#bookmark-shadow-quiet-delay-minutes")
        quiet.fill("3")
        quiet.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().quietDelayMs === 180000", "e2e delay update while disabled")
        settle_e2e(page)
        bookmark_calls_disabled = page.evaluate("() => window.__shadowE2E.bookmarkCalls.slice()")
        recorder.check("zero chrome.bookmarks calls while shadow disabled (refresh + settings update)", len(bookmark_calls_disabled) == 0, bookmark_calls_disabled)
        recorder.check("checkbox stays unchecked after refresh while disabled in real e2e", not page.locator("#bookmarkShadowEnabled").is_checked())
        quiet.fill("2")
        quiet.evaluate("el => el.blur()")
        wait_for_page_flag(page, "() => window.__shadowE2E.coordinator.getSettings().quietDelayMs === 120000", "e2e quiet restored while disabled")
        settle_e2e(page)
        # Re-enable runs coordinator.setEnabled(true) reconcile and persists enabled true.
        page.locator("#bookmarkShadowEnabled").check()
        wait_for_page_flag(page, "async () => (await chrome.storage.local.get('bookmarkShadow')).bookmarkShadow.enabled === true", "e2e re-enabled persisted")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-disabled-notice').classList.contains('hidden')", "e2e disabled notice hidden after re-enable")
        settle_e2e(page)
        status = page.evaluate("async () => await window.__shadowE2E.coordinator.refreshStatus()")
        recorder.check("re-enabled coordinator status enabled and no error", status.get("enabled") is True and status.get("lastError") is None, status)
        recorder.check("options UI shows enabled after re-enable", "Enabled" in page.locator("#bookmark-shadow-status-enabled").inner_text())
        recorder.check("sync button enabled after re-enable", not page.locator("#bookmark-shadow-sync-now").is_disabled())

    with recorder.scenario("e2e-sync-now-real-flush"):
        page.evaluate("() => { window.__shadowE2E.calls = []; window.__shadowE2E.bookmarkCalls.length = 0; window.__shadowE2E.bookmarkCalls.push({ method: 'sentinel' }); }")
        page.locator("#bookmark-shadow-sync-now").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.flushCalls >= 1", "e2e flush call")
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-sync-now').disabled", "e2e sync button idle after flush")
        settle_e2e(page)
        recorder.check("real coordinator flushNow executed by Sync bookmarks now", page.evaluate("() => window.__shadowE2E.flushCalls") == 1)
        recorder.check("pending outbox after real flush is 0", page.locator("#bookmark-shadow-pending-outbox").inner_text() == "0")
        recorder.check("no action error after real flush", page.locator("#bookmark-shadow-action-error").evaluate("el => el.classList.contains('hidden')") or page.locator("#bookmark-shadow-action-error").inner_text().strip() == "")
        recorder.check("no status lastError after real flush", page.locator("#bookmark-shadow-last-error").inner_text() == "None")

    with recorder.scenario("e2e-restore-from-real-bookmarks-new-replace-bound"):
        page.evaluate("() => { window.__shadowE2E.calls = []; }")
        page.locator("#bookmark-shadow-restore-open").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'LIST_BOOKMARK_RESTORE_SOURCES')", "e2e list sources")
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-restore-sources .shadow-source-row').length === 2", "e2e source rows rendered")
        alpha_folder_id = page.evaluate("() => window.__shadowE2E.alphaFolder.id")
        snapshot_folder_id = page.evaluate("() => window.__shadowE2E.snapshotFolder.id")
        alpha_session_id = page.evaluate("() => window.__shadowE2E.alphaSessionId")
        alpha_row = page.locator(f'#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="{alpha_folder_id}"]')
        snapshot_row = page.locator(f'#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="{snapshot_folder_id}"]')
        recorder.check("real mapped folder lists real mappedSessionId", alpha_session_id in alpha_row.inner_text(), alpha_row.inner_text())
        recorder.check("real unbound folder displays not bound and disables replace", "Not bound" in snapshot_row.inner_text() and snapshot_row.locator('button[data-action="restore-replace"]').is_disabled())

        # Already-bound new-session attempt: real importer raises BOOKMARK_FOLDER_ALREADY_BOUND; UI explains it.
        sessions_before = page.evaluate("async () => (await window.__shadowE2E.repo.listSessions()).length")
        alpha_row.locator('button[data-action="restore-new"]').click()
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-error').textContent.includes('already bound')", "e2e already-bound error displayed")
        error_text = page.locator("#bookmark-shadow-action-error").inner_text()
        recorder.check("real BOOKMARK_FOLDER_ALREADY_BOUND error names real bound session", alpha_session_id in error_text, error_text)
        sessions_after_bound_error = page.evaluate("async () => (await window.__shadowE2E.repo.listSessions()).length")
        recorder.check("already-bound new-session error does not create duplicate session", sessions_after_bound_error == sessions_before)

        # Restore unbound folder as new session via real importer.importInitialFromBookmarks.
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check() if not page.locator("#bookmark-shadow-restore-confirm-checkbox").is_checked() else None
        # Re-open selection for Snapshot row (the previous failed confirmation row remains visible; click snapshot restore-new).
        snapshot_row = page.locator(f'#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="{snapshot_folder_id}"]')
        snapshot_row.locator('button[data-action="restore-new"]').click()
        recorder.check("new restore selection resets confirmation checkbox", not page.locator("#bookmark-shadow-restore-confirm-checkbox").is_checked())
        recorder.check("confirmation button disabled again for new selection", page.locator("#bookmark-shadow-restore-confirm-button").is_disabled())
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS' && call.mode === 'new-session' && call.bookmarkFolderId === window.__shadowE2E.snapshotFolder.id && call.confirmed === true)", "e2e new-session restore message")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-action-notice').textContent.includes('Restore from bookmarks completed for session')", "e2e new session success notice")
        settle_e2e(page)
        notice_text = page.locator("#bookmark-shadow-action-notice").inner_text()
        sessions_after = page.evaluate("async () => await window.__shadowE2E.repo.listSessions()")
        new_snapshot_session = next((session for session in sessions_after if session.get("name") == "Snapshot Session"), None)
        recorder.check("real repository contains new Snapshot Session created by restore", new_snapshot_session is not None, sessions_after)
        recorder.check("success notice names the real created UUID session id", new_snapshot_session is not None and new_snapshot_session["sessionId"] in notice_text, notice_text)
        snapshot_nodes = page.evaluate("async (sessionId) => await window.__shadowE2E.store.getAllByIndex('nodes', 'bySessionId', sessionId)", new_snapshot_session["sessionId"])
        recorder.check("new session imported real Snapshot page node", len(snapshot_nodes) == 1 and snapshot_nodes[0].get("title") == "Snapshot page" and snapshot_nodes[0].get("url") == "https://snapshot.example/", snapshot_nodes)
        snapshot_children_after_new = page.evaluate("async () => await chrome.bookmarks.getChildren(window.__shadowE2E.snapshotFolder.id)")
        recorder.check("restore new-session never modifies source bookmark folder", len(snapshot_children_after_new) == 1 and snapshot_children_after_new[0].get("title") == "Snapshot page", snapshot_children_after_new)

        # Modify Alpha bookmark folder then restore into the mapped Alpha session with explicit confirmation.
        page.evaluate("() => window.__shadowE2E.addBookmark(window.__shadowE2E.alphaFolder.id, 'Replacement title', 'https://replacement.example/')")
        page.evaluate("() => { window.__shadowE2E.calls = []; }")
        page.locator("#bookmark-shadow-restore-open").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'LIST_BOOKMARK_RESTORE_SOURCES')", "e2e reload sources")
        wait_for_ui(page, f"document.querySelectorAll('#bookmark-shadow-restore-sources .shadow-source-row').length === 2", "e2e sources reloaded")
        alpha_row = page.locator(f'#bookmark-shadow-restore-sources .shadow-source-row[data-bookmark-folder-id="{alpha_folder_id}"]')
        alpha_row.locator('button[data-action="restore-replace"]').click()
        wait_for_ui(page, "!document.getElementById('bookmark-shadow-restore-confirmation').classList.contains('hidden')", "e2e replace confirmation visible")
        confirm_text = page.locator("#bookmark-shadow-restore-confirm-text").inner_text()
        recorder.check("real replace confirmation names mapped session and warns destructive", alpha_session_id in confirm_text and "Destructive replacement" in confirm_text, confirm_text)
        page.locator("#bookmark-shadow-restore-confirm-checkbox").check()
        page.locator("#bookmark-shadow-restore-confirm-button").click()
        wait_for_page_flag(page, f"() => window.__shadowE2E.calls.some(call => call.type === 'RESTORE_SESSION_FROM_BOOKMARKS' && call.mode === 'replace-session' && call.sessionId === '{alpha_session_id}' && call.confirmed === true)", "e2e replace-session restore message")
        wait_for_ui(page, f"document.getElementById('bookmark-shadow-action-notice').textContent.includes('{alpha_session_id}')", "e2e replace success notice")
        settle_e2e(page)
        alpha_nodes = page.evaluate("async (sessionId) => await window.__shadowE2E.store.getAllByIndex('nodes', 'bySessionId', sessionId)", alpha_session_id)
        titles = sorted(node.get("title") for node in alpha_nodes)
        alpha_node_ids = sorted(node.get("logicalId") for node in alpha_nodes)
        old_alpha_node_ids = page.evaluate("() => window.__shadowE2E.alphaSessionNodeIds")
        recorder.check("real restoreSession replaced Alpha session nodes with bookmark snapshot contents",
                       titles == ["Alpha page", "Replacement title"] and len(alpha_nodes) == 2
                       and not any(logical_id in alpha_node_ids for logical_id in old_alpha_node_ids),
                       {"titles": titles, "nodeIds": alpha_node_ids, "oldNodeIds": old_alpha_node_ids})
        alpha_children_count = page.evaluate("async () => (await chrome.bookmarks.getChildren(window.__shadowE2E.alphaFolder.id)).length")
        recorder.check("restore into mapped session did not duplicate bookmark folder children", alpha_children_count == 2, alpha_children_count)
        alpha_session_sessions = page.evaluate("async () => (await window.__shadowE2E.repo.listSessions()).filter(session => session.sessionId === window.__shadowE2E.alphaSessionId).length")
        recorder.check("replace-session keeps exactly one mapped session for folder", alpha_session_sessions == 1)
        page.locator("#bookmark-shadow-restore-close").click()

    with recorder.scenario("e2e-conflict-choices-real-coordinator"):
        snapshot_session_id = page.evaluate("async () => (await window.__shadowE2E.repo.listSessions()).find(session => session.name === 'Snapshot Session').sessionId")
        conflict_ids = page.evaluate("""async (snapshotSessionId) => {
            const hooks = window.__shadowE2E;
            const tab1 = await hooks.addExtraTab(snapshotSessionId, 'Extra dismiss tab', 'https://extra-dismiss.example/');
            const tab2 = await hooks.addExtraTab(snapshotSessionId, 'Extra delete tab', 'https://extra-delete.example/');
            await hooks.insertConflict({
                conflictId: 'e2e-conflict-content',
                type: 'content',
                logicalId: tab1,
                bookmarkId: null,
                localSnapshot: { title: 'Local conflict title', url: 'https://local-conflict.example/' },
                externalSnapshot: { title: 'Bookmark conflict title', url: 'https://bookmark-conflict.example/' },
                baseSnapshot: { title: 'Base conflict title', url: 'https://base-conflict.example/' },
                createdAt: 100,
                updatedAt: 100,
                status: 'pending'
            });
            await hooks.insertConflict({
                conflictId: 'e2e-conflict-delete',
                type: 'delete',
                logicalId: tab2,
                bookmarkId: null,
                localSnapshot: { node: { logicalId: tab2, title: 'Local conflict delete tab', url: 'https://delete-conflict.example/' } },
                externalSnapshot: { removed: true },
                baseSnapshot: null,
                createdAt: 200,
                updatedAt: 200,
                status: 'pending'
            });
            return { tab1, tab2 };
        }""", snapshot_session_id)
        page.evaluate("() => { window.__shadowE2E.calls = []; }")
        page.locator("#bookmark-shadow-refresh").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'GET_BOOKMARK_SHADOW_STATUS')", "e2e refresh with 2 conflicts")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-unresolved-conflicts').textContent === '2'", "e2e unresolved count 2")
        badge = page.locator("#bookmark-shadow-conflict-badge")
        recorder.check("real coordinator unresolvedConflictCount reflected in badge", badge.inner_text() == "2" and not badge.evaluate("el => el.classList.contains('hidden')"))
        page.locator("#bookmark-shadow-resolve-conflicts").click()
        wait_for_page_flag(page, "() => window.__shadowE2E.calls.some(call => call.type === 'LIST_BOOKMARK_CONFLICTS')", "e2e list conflicts")
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 2", "e2e conflict rows rendered")
        content_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="e2e-conflict-content"]')
        delete_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="e2e-conflict-delete"]')
        content_text = content_row.inner_text()
        recorder.check("real content conflict displays real local/external snapshot fields", "Local conflict title" in content_text and "Bookmark conflict title" in content_text and "https://local-conflict.example/" in content_text, content_text)
        recorder.check("real delete conflict displays removed externally", "removed externally" in delete_row.inner_text())
        page.evaluate("() => { window.__shadowE2E.resolveCalls = []; }")
        content_row.locator('button[data-choice="dismiss-keep-detached"]').click()
        wait_for_page_flag(page, "() => window.__shadowE2E.resolveCalls.some(call => call.conflictId === 'e2e-conflict-content')", "e2e dismiss resolve call")
        settle_e2e(page)
        dismiss_call = page.evaluate("() => window.__shadowE2E.resolveCalls.find(call => call.conflictId === 'e2e-conflict-content')")
        recorder.check("real dismiss call payload exact with confirmed true", dismiss_call == {"type": "RESOLVE_BOOKMARK_CONFLICT", "conflictId": "e2e-conflict-content", "choice": "dismiss-keep-detached", "confirmed": True}, dismiss_call)
        tab1_exists = page.evaluate("async (logicalId) => Boolean(await window.__shadowE2E.repo.getNode(logicalId))", conflict_ids["tab1"])
        recorder.check("real dismiss-keep-detached keeps logical node", tab1_exists is True)
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 1", "e2e one conflict remains after dismiss")

        # delete-logical: no resolve before confirmation; then real repository node deleted.
        page.evaluate("() => { window.__shadowE2E.resolveCalls = []; }")
        delete_row = page.locator('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id="e2e-conflict-delete"]')
        delete_row.locator('button[data-choice="delete-logical"]').click()
        wait_for_ui(page, "!document.querySelector('#bookmark-shadow-conflicts-list .shadow-conflict-row[data-conflict-id=\"e2e-conflict-delete\"] [data-role=\"delete-confirm-box\"]').classList.contains('hidden')", "e2e delete confirm box visible")
        time.sleep(0.1)
        recorder.check("real delete-logical requires confirmation before any coordinator resolve call", page.evaluate("() => window.__shadowE2E.resolveCalls.length") == 0)
        confirm_button = delete_row.locator('[data-role="delete-confirm-button"]')
        recorder.check("real delete confirm button disabled before checkbox", confirm_button.is_disabled())
        delete_row.locator('[data-role="delete-confirm-checkbox"]').check()
        confirm_button.click()
        wait_for_page_flag(page, "() => window.__shadowE2E.resolveCalls.some(call => call.conflictId === 'e2e-conflict-delete')", "e2e delete resolve call")
        settle_e2e(page)
        delete_call = page.evaluate("() => window.__shadowE2E.resolveCalls.find(call => call.conflictId === 'e2e-conflict-delete')")
        recorder.check("real delete-logical payload exact with confirmed true", delete_call == {"type": "RESOLVE_BOOKMARK_CONFLICT", "conflictId": "e2e-conflict-delete", "choice": "delete-logical", "confirmed": True}, delete_call)
        tab2_exists = page.evaluate("async (logicalId) => Boolean(await window.__shadowE2E.repo.getNode(logicalId))", conflict_ids["tab2"])
        recorder.check("real coordinator resolved delete-logical actually deleted logical node", tab2_exists is False)
        conflict_row_status = page.evaluate("async () => (await window.__shadowE2E.store.readAll('shadowConflicts')).map(conflict => ({ conflictId: conflict.conflictId, status: conflict.status, resolution: conflict.resolution }))")
        recorder.check("resolved conflicts persisted as resolved in shadowConflicts",
                       all(entry["status"] == "resolved" for entry in conflict_row_status)
                       and next(entry for entry in conflict_row_status if entry["conflictId"] == "e2e-conflict-content")["resolution"] == "dismiss-keep-detached"
                       and next(entry for entry in conflict_row_status if entry["conflictId"] == "e2e-conflict-delete")["resolution"] == "delete-logical", conflict_row_status)
        wait_for_ui(page, "document.querySelectorAll('#bookmark-shadow-conflicts-list .shadow-conflict-row').length === 0", "e2e conflicts list empty after delete")
        wait_for_ui(page, "document.getElementById('bookmark-shadow-unresolved-conflicts').textContent === '0'", "e2e unresolved count 0 after delete")
        recorder.check("conflict badge hidden after all conflicts resolved", page.locator("#bookmark-shadow-conflict-badge").evaluate("el => el.classList.contains('hidden')"))

    recorder.check("e2e phase produced no uncaught page errors", len(page_errors) == 0, page_errors)
    evidence["e2e_page_errors"] = page_errors
    evidence["e2e_console_errors"] = console_errors
    evidence["browser_chromium"] = context.browser.version
    page.screenshot(path=str(evidence["_artifacts"] / "options-e2e.png"), full_page=True)
    page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Directory for the disposable extension copy and profile")
    parser.add_argument("--executable", type=Path, default=None, help="Explicit full Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Show the isolated browser window instead of running headless")
    args = parser.parse_args()
    repo_root = Path(__file__).resolve().parents[1]
    manifest, manifest_checks = verify_manifest_source(repo_root)
    print(f"Manifest source checks passed: {len(manifest_checks)}/{len(manifest_checks)}", flush=True)

    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    artifacts_root = args.artifacts_dir if args.artifacts_dir is not None else base_temp
    artifacts_root.mkdir(parents=True, exist_ok=True)
    artifacts = Path(tempfile.mkdtemp(prefix="bookmark-shadow-options-", dir=artifacts_root))
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    shutil.copytree(repo_root / "src", extension)
    # Isolate this Options/shadow verifier from the production background service worker. The page injects
    # its own chrome.runtime.sendMessage responder and drives real core modules directly; a live production
    # background would also boot against this extension origin, create a fresh timestamp-named session for
    # the test window, and mirror that session folder under the shared InfiniTabs Sessions bookmark root,
    # breaking source-folder counts. Keep an empty module service worker so extension ID discovery via
    # context.service_workers still works, without production background behavior contaminating the test.
    (extension / "background.js").write_text(
        "// Test-only no-op service worker: the Options/shadow harness supplies its own dispatcher.\n",
        encoding="utf-8"
    )
    # Generated e2e harness page: real options.html plus a harness module loaded before options.js.
    options_html = (repo_root / "src" / "options.html").read_text(encoding="utf-8")
    marker = '  <script type="module" src="options.js"></script>'
    if marker not in options_html:
        raise RuntimeError("Could not locate options.js script tag in options.html")
    e2e_html = options_html.replace(marker, '  <script type="module" src="shadow-e2e-harness.js"></script>\n' + marker)
    (extension / "shadow-e2e.html").write_text(e2e_html, encoding="utf-8")
    (extension / "shadow-e2e-harness.js").write_text(E2E_HARNESS_MODULE, encoding="utf-8")

    executable = find_chromium_executable(args.executable)
    recorder = CheckRecorder()
    evidence = {
        "artifacts": str(artifacts),
        "extension": str(extension),
        "isolated_profile": str(profile),
        "executable": executable or "Playwright bundled Chromium",
        "script_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "manifest_checks": manifest_checks,
        "manifest_permissions": manifest.get("permissions"),
        "manifest_version": manifest.get("version")
    }
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    print(f"Isolated profile: {profile}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1100, "height": 1000},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(20000)
                extension_id, _worker = get_extension_id_and_worker(context, profile, extension)
                evidence["extension_id"] = extension_id
                evidence["chromium"] = context.browser.version
                print(f"Extension ID: {extension_id}", flush=True)
                print(f"Chromium: {evidence['chromium']} ({evidence['executable']})", flush=True)
                recorder.check("extension loaded with generated extension id", bool(extension_id))
                evidence["_artifacts"] = artifacts
                run_stub_phase(context, extension_id, recorder, evidence)
                run_e2e_phase(context, extension_id, recorder, evidence)
                evidence.pop("_artifacts", None)
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL bookmark shadow settings verification: {error}", file=sys.stderr, flush=True)
        raise
    evidence["passed"] = len(recorder.checks)
    evidence["total"] = len(recorder.checks)
    evidence["checks"] = recorder.checks
    evidence["scenarios"] = recorder.scenarios
    evidence["manifest_passed"] = len(manifest_checks)
    evidence["manifest_total"] = len(manifest_checks)
    evidence["createdAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    (artifacts / "evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
    shutil.rmtree(profile, ignore_errors=True)
    total_checks = len(recorder.checks) + len(manifest_checks)
    print(f"PASS Smart Bookmark Shadow Options checks: {len(recorder.checks)}/{len(recorder.checks)} + manifest {len(manifest_checks)}/{len(manifest_checks)}", flush=True)
    print(f"PASS real Chromium evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    main()

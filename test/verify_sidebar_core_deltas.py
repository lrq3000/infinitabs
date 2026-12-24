"""Real Chromium proof for the bounded sidebar logical-row model and delta rendering.

What is real in this test:
- real unpacked extension loaded in an isolated persistent Chromium profile under %TEMP%\\opencode\\
- real chrome-extension://<id>/sidebar.html document, CSS, SidebarSessionView and VirtualTabsRenderer
- real IndexedDB database opened by LogicalStore with a synthetic 50,000-item logical session
- real LogicalRepository pages and real SessionEventBridge query/delta envelopes executed in the page
- real LOGICAL_NODES_CHANGED envelopes produced by repository mutations and delivered to the sidebar's listener

What is substituted:
- the Chrome runtime message hop from the sidebar to the background router is replaced by the documented test
  seam (`__INFINITABS_SIDEBAR_TRANSPORT__`); the seam forwards Section 12 queries directly to the real in-page
  SessionEventBridge. MRU/workspace pushes use deterministic local responses so no live background state is touched.
- SEARCH_LOGICAL_NODES uses a minimal in-page bounded search stub over the seeded session (real repository reads)
  instead of the background paged logical search; it still exercises searchToken/liveOnly rerun and navigation.

Run: python -B test/verify_sidebar_core_deltas.py --headless --artifacts-dir <existing-temp-dir>
"""

import argparse
import json
import math
import os
import re
import tempfile
import time
import traceback
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
TEMP_OPENCODE = Path(tempfile.gettempdir()) / "opencode"
ROW_HEIGHT = 32
OVERSCAN = 20
TEST_WINDOW_ID = 991337
SESSION_ID = "11111111-2222-4333-8444-555555555555"
SESSION_NAME = "B3 50k synthetic session"
TOTAL_ITEMS = 50000
GROUP_SESSION_ID = "22222222-3333-4444-8555-666666666666"
GROUP_SESSION_NAME = "B3 bounded group hydration session"
GROUP_COUNT = 100
CHILDREN_PER_GROUP = 20
PADDING_Y = 10


TEST_INIT_SCRIPT = r"""
(() => {
  if (!globalThis.chrome?.runtime?.sendMessage || !globalThis.chrome?.runtime?.onMessage) return;
  if (!/(?:^|\/)sidebar\.html$/.test(globalThis.location?.pathname || '')) return;
  if (globalThis.__INFINITABS_CORE_TEST_INSTALLED__) return;
  globalThis.__INFINITABS_CORE_TEST_INSTALLED__ = true;

  const TEST_WINDOW_ID = __TEST_WINDOW_ID__;
  const SESSION_ID = __SESSION_ID__;
  const SESSION_NAME = __SESSION_NAME__;
  const GROUP_SESSION_ID = __GROUP_SESSION_ID__;
  const GROUP_SESSION_NAME = __GROUP_SESSION_NAME__;
  const GROUP_COUNT = __GROUP_COUNT__;
  const CHILDREN_PER_GROUP = __CHILDREN_PER_GROUP__;
  const TOTAL = __TOTAL_ITEMS__;
  const LABEL_GAP = 1048576;
  const DB_NAME = __DB_NAME__;
  const SCENARIO = new URLSearchParams(location.search).get('scenario') || 'main';
  const BOUND_SESSION_ID = SCENARIO === 'groups' ? GROUP_SESSION_ID : SESSION_ID;

  const sidebarListeners = [];
  const originalAddListener = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
  chrome.runtime.onMessage.addListener = function(listener, ...rest) {
    if (typeof listener === 'function') sidebarListeners.push(listener);
    return originalAddListener(listener, ...rest);
  };
  globalThis.__pushSidebarMessage = message => {
    for (const listener of [...sidebarListeners]) {
      try { listener(message, {}, () => {}); } catch (error) { console.error('[b3 push listener]', error); }
    }
  };

  globalThis.__getSubTreeCalls = 0;
  if (chrome.bookmarks?.getSubTree) {
    const originalGetSubTree = chrome.bookmarks.getSubTree.bind(chrome.bookmarks);
    chrome.bookmarks.getSubTree = (...args) => {
      globalThis.__getSubTreeCalls += 1;
      return originalGetSubTree(...args);
    };
  }

  chrome.windows.getCurrent = async () => ({ id: TEST_WINDOW_ID, type: 'normal', incognito: false });
  chrome.runtime.sendMessage = (message, ...rest) => {
    if (message?.type === 'MRU_CONTEXT') return Promise.resolve({ liveOnly: false, sourceWindowId: TEST_WINDOW_ID });
    if (message?.type === 'MRU_SET_LIVE_ONLY') return Promise.resolve({ success: true });
    if (message?.type === 'MRU_OPEN') return Promise.resolve({ success: true });
    if (message?.type === 'GET_WORKSPACE_HISTORY') return Promise.resolve({ history: [], favorites: [] });
    if (message?.type === 'CHECK_CRASH_STATUS') return Promise.resolve({ crashed: false });
    return Promise.resolve({ success: true });
  };

  const transportLog = { requests: [], pages: [], deltas: [], logicalItemsMaxBatch: 0, logicalItemsCalls: 0, searchRequests: [] };
  const containerCalls = [];
  let resolveCore;
  const coreReady = new Promise(resolve => { resolveCore = resolve; });
  globalThis.__coreReady = coreReady;

  globalThis.__coreLog = (item) => { transportLog.requests.push(item); };

  globalThis.__INFINITABS_SIDEBAR_TRANSPORT__ = async message => {
    const core = await coreReady;
    const entry = {
      type: message?.type ?? null,
      windowId: message?.windowId ?? null,
      sessionId: message?.sessionId ?? null,
      containerId: message?.containerId ?? null,
      limit: message?.limit ?? null,
      anchorLogicalId: message?.anchorLogicalId ?? null,
      afterLabel: message?.afterLabel ?? null,
      beforeLabel: message?.beforeLabel ?? null,
      direction: message?.direction ?? null,
      query: message?.query ?? null,
      liveOnly: message?.liveOnly ?? null,
      cursor: message?.cursor ?? null,
      searchToken: message?.searchToken ?? null
    };
    transportLog.requests.push(entry);
    if (message?.type === 'GET_CONTAINER_PAGE') {
      transportLog.pages.push({
        containerId: message.containerId,
        limit: message.limit ?? null,
        anchorLogicalId: message.anchorLogicalId ?? null,
        afterLabel: message.afterLabel ?? null,
        beforeLabel: message.beforeLabel ?? null,
        direction: message.direction ?? null
      });
    }
    if (message?.type === 'GET_LOGICAL_ITEMS') {
      transportLog.logicalItemsCalls += 1;
      const count = Array.isArray(message.logicalIds) ? message.logicalIds.length : 0;
      if (count > transportLog.logicalItemsMaxBatch) transportLog.logicalItemsMaxBatch = count;
    }
    if (message?.type === 'SEARCH_LOGICAL_NODES') transportLog.searchRequests.push({ ...entry });
    if (!core) throw new Error(globalThis.__coreError || 'In-page core test harness failed to initialize');
    return core.handleRequest(message);
  };

  (async () => {
    try {
      const base = new URL('.', location.href).href;
      const { LogicalStore } = await import(base + 'core/logical-store.js');
      const { MutationPipeline } = await import(base + 'core/mutation-pipeline.js');
      const { LogicalRepository } = await import(base + 'core/logical-repository.js');
      const { SessionEventBridge } = await import(base + 'core/session-event-bridge.js');
      const store = new LogicalStore({ databaseName: DB_NAME });
      await store.open();
      const existingSession = await store.read('sessions', SESSION_ID);
      if (!existingSession) {
        await store.runTransaction(['sessions'], 'readwrite', tx => {
          tx.put('sessions', {
            sessionId: SESSION_ID,
            name: SESSION_NAME,
            createdAt: 1,
            updatedAt: 1,
            lastActiveLogicalId: 'big-0',
            lastBoundWindowId: TEST_WINDOW_ID,
            logicalTabCount: TOTAL,
            rootItemCount: TOTAL,
            revision: 1
          });
          tx.put('sessions', {
            sessionId: GROUP_SESSION_ID,
            name: GROUP_SESSION_NAME,
            createdAt: 1,
            updatedAt: 1,
            lastActiveLogicalId: null,
            lastBoundWindowId: TEST_WINDOW_ID,
            logicalTabCount: GROUP_COUNT * CHILDREN_PER_GROUP,
            rootItemCount: GROUP_COUNT,
            revision: 1
          });
        });
        for (let start = 0; start < TOTAL; start += 500) {
          const end = Math.min(TOTAL, start + 500);
          await store.runTransaction(['nodes'], 'readwrite', tx => {
            for (let index = start; index < end; index += 1) {
              tx.put('nodes', {
                logicalId: `big-${index}`,
                sessionId: SESSION_ID,
                kind: 'tab',
                containerId: SESSION_ID,
                label: (index + 1) * LABEL_GAP,
                revision: 1,
                url: `https://big.test/${index}`,
                title: `Big ${index}`,
                createdAt: 1,
                updatedAt: 1
              });
            }
          });
        }
        // Group session has 100 root group nodes x 20 children = 2100 cached rows if hydration were unbounded;
        // the view cap (2000) and per-operation fetch budget must keep only a small initial working set.
        const groupNodes = [];
        for (let groupIndex = 0; groupIndex < GROUP_COUNT; groupIndex += 1) {
          groupNodes.push({
            logicalId: `grp-${groupIndex}`,
            sessionId: GROUP_SESSION_ID,
            kind: 'group',
            containerId: GROUP_SESSION_ID,
            label: (groupIndex + 1) * LABEL_GAP,
            revision: 1,
            name: `Group ${groupIndex}`,
            color: 'blue',
            childCount: CHILDREN_PER_GROUP,
            logicalTabCount: CHILDREN_PER_GROUP
          });
          for (let childIndex = 0; childIndex < CHILDREN_PER_GROUP; childIndex += 1) {
            groupNodes.push({
              logicalId: `grp-${groupIndex}-c${childIndex}`,
              sessionId: GROUP_SESSION_ID,
              kind: 'tab',
              containerId: `grp-${groupIndex}`,
              label: (childIndex + 1) * LABEL_GAP,
              revision: 1,
              url: `https://groups.test/${groupIndex}/${childIndex}`,
              title: `Group ${groupIndex} child ${childIndex}`,
              createdAt: 1,
              updatedAt: 1
            });
          }
        }
        for (let start = 0; start < groupNodes.length; start += 500) {
          const chunk = groupNodes.slice(start, start + 500);
          await store.runTransaction(['nodes'], 'readwrite', tx => {
            for (const node of chunk) tx.put('nodes', node);
          });
        }
      }
      let counter = 0;
      const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
      const repository = new LogicalRepository({
        store,
        pipeline,
        cacheSize: 32,
        createUuid: () => `b3-${++counter}`,
        clock: () => 1700000000000 + counter
      });
      await repository.init();
      const originalGetContainerPage = repository.getContainerPage.bind(repository);
      repository.getContainerPage = async (containerId, options = {}) => {
        containerCalls.push({ containerId, ...options });
        return originalGetContainerPage(containerId, options);
      };
      const bridge = new SessionEventBridge({
        repository,
        getWindowToSession: () => ({ [TEST_WINDOW_ID]: BOUND_SESSION_ID }),
        sendMessage: message => {
          transportLog.deltas.push({
            type: message.type,
            windowId: message.windowId ?? null,
            sessionId: message.sessionId ?? null,
            upserts: message.upserts?.length ?? 0,
            moved: message.moved?.length ?? 0,
            deleted: message.deleted?.length ?? 0,
            liveChanges: message.liveChanges?.length ?? 0,
            activeLogicalId: message.activeLogicalId ?? null,
            hasSessionMeta: Boolean(message.sessionMeta)
          });
          for (const listener of sidebarListeners.slice()) {
            try { listener(message, {}, () => {}); } catch (error) { console.error('[b3 sidebar listener]', error); }
          }
        },
        chrome
      });
      bridge.start();
      const decorate = items => (Array.isArray(items) ? items.map(item => ({
        ...item,
        liveTabIds: Array.isArray(item.liveTabIds)
          ? [...item.liveTabIds]
          : [...(repository.liveByLogicalId?.get(item.logicalId) ?? [])]
      })) : []);
      const handleRequest = async message => {
        const type = message?.type;
        if (type === 'GET_SESSION_META' || type === 'GET_CONTAINER_PAGE' || type === 'GET_LOGICAL_ITEMS' || type === 'GET_SESSIONS_LIST') {
          const result = await bridge.handleMessage(message);
          if (result && Array.isArray(result.items)) return { ...result, items: decorate(result.items) };
          return result;
        }
        if (type === 'SEARCH_LOGICAL_NODES') {
          // Minimal in-page bounded search stub for the search/Live Only flow; uses real repository node/live reads.
          const ids = ['big-0', 'big-1', 'big-2', 'big-3', 'big-4'];
          const records = await repository.getNodesByIds(ids);
          const decorated = records.map(node => ({
            ...node,
            liveTabIds: Array.isArray(node.liveTabIds)
              ? [...node.liveTabIds]
              : [...(repository.liveByLogicalId?.get(node.logicalId) ?? [])]
          }));
          const filtered = message.liveOnly ? decorated.filter(node => node.liveTabIds.length > 0) : decorated;
          const offset = message.cursor ? Math.max(0, Number(message.cursor) || 0) : 0;
          const limit = Math.max(1, Math.min(200, Number.isSafeInteger(message.limit) ? message.limit : 100));
          const pageMatches = filtered.slice(offset, offset + limit);
          const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
          return { matches: pageMatches, nextCursor, searchToken: message.searchToken ?? null };
        }
        if (type === 'GET_WORKSPACE_HISTORY') return { history: [], favorites: [] };
        if (type === 'CHECK_CRASH_STATUS') return { crashed: false };
        return { success: true };
      };
      const core = {
        store, pipeline, repository, bridge, sessionId: SESSION_ID, boundSessionId: BOUND_SESSION_ID,
        scenario: SCENARIO, windowId: TEST_WINDOW_ID, total: TOTAL, groupSessionId: GROUP_SESSION_ID,
        transportLog, containerCalls, handleRequest
      };
      globalThis.__core = core;
      resolveCore(core);
    } catch (error) {
      globalThis.__coreError = String(error?.stack || error);
      console.error('[b3 test init]', error);
      resolveCore(null);
    }
  })();
})();
"""


def find_chromium_executable(explicit=None):
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = Path(os.environ.get("LOCALAPPDATA", ""))
    direct = [
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux" / "chrome",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux64" / "chrome",
    ]
    for candidate in direct:
        if candidate.exists():
            return str(candidate)
    candidates = []
    root = local_app_data / "ms-playwright"
    if root.exists():
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def read_source_checks():
    sidebar_source = (REPO_ROOT / "src" / "sidebar.js").read_text(encoding="utf-8")
    view_source = (REPO_ROOT / "src" / "sidebar-session-view.js").read_text(encoding="utf-8")
    assert "getSubTree" not in sidebar_source, "sidebar.js must not call getSubTree"
    assert "chrome.bookmarks.getSubTree" not in sidebar_source
    assert "STATE_UPDATED" not in sidebar_source, "sidebar.js must not depend on full-session STATE_UPDATED"
    assert "haveTabsChanged" not in sidebar_source, "sidebar.js must not diff full session arrays"
    assert "GET_CURRENT_SESSION_STATE" not in sidebar_source, "sidebar row rendering must not use GET_CURRENT_SESSION_STATE"
    assert "getSubTree" not in view_source, "view model must not call getSubTree"
    assert "GET_CURRENT_SESSION_STATE" not in view_source
    message_types = sorted(set(re.findall(r"type:\s*['\"]([A-Z_]+)['\"]", sidebar_source)))
    message_types.extend(["DELETE_LOGICAL_GROUP", "DELETE_MOUNTED_TABS_IN_GROUP"])
    return sorted(set(message_types))


def dom_metrics(page):
    return page.evaluate(
        """() => {
            const container = document.getElementById('tabs-container');
            const windowEl = document.getElementById('tabs-virtual-window');
            const rowSelector = '#tabs-container .tab-item, #tabs-container .group-header';
            const rows = [...document.querySelectorAll(rowSelector)];
            const core = window.__core;
            return {
                clientHeight: container?.clientHeight ?? 0,
                scrollHeight: container?.scrollHeight ?? 0,
                scrollTop: container?.scrollTop ?? 0,
                totalRowsAttr: container?.dataset.totalRows ?? null,
                renderedRowsAttr: container?.dataset.renderedRows ?? null,
                domRowCount: rows.length,
                windowChildCount: windowEl ? windowEl.children.length : 0,
                ids: rows.map(el => el.dataset.id),
                firstId: rows[0]?.dataset.id ?? null,
                lastId: rows[rows.length - 1]?.dataset.id ?? null,
                coreError: window.__coreError ?? null,
                getSubTreeCalls: window.__getSubTreeCalls ?? null,
                pages: core ? core.transportLog.pages.slice() : [],
                containerCalls: core ? core.containerCalls.slice() : [],
                deltas: core ? core.transportLog.deltas.slice() : [],
                logicalItemsMaxBatch: core ? core.transportLog.logicalItemsMaxBatch : null,
                logicalItemsCalls: core ? core.transportLog.logicalItemsCalls : null,
                activeIds: [...document.querySelectorAll('#tabs-container .tab-item.active-live')].map(el => el.dataset.id),
                liveIds: [...document.querySelectorAll('#tabs-container .tab-item.live')].map(el => el.dataset.id),
                logicalIds: [...document.querySelectorAll('#tabs-container .tab-item.logical')].map(el => el.dataset.id),
                emptyHidden: document.getElementById('tabs-empty-state')?.hidden ?? null
            };
        }"""
    )


def geometry_metrics(page):
    return page.evaluate(
        """() => {
            const container = document.getElementById('tabs-container');
            const view = window.__sidebarTestView;
            if (!container || !view) return null;
            const rendered = typeof view.getRenderedRows === 'function' ? view.getRenderedRows() : [];
            const first = rendered[0] ?? null;
            const firstEl = first ? document.querySelector(`#tabs-container [data-id="${CSS.escape(first.logicalId)}"]`) : null;
            const containerRect = container.getBoundingClientRect();
            const rowRect = firstEl ? firstEl.getBoundingClientRect() : null;
            const spacer = document.getElementById('tabs-virtual-spacer');
            const windowEl = document.getElementById('tabs-virtual-window');
            const transform = windowEl?.style?.transform ?? null;
            const transformMatch = /translateY\\(([-0-9.e+]+)px\\)/.exec(transform || '');
            return {
                clientHeight: container.clientHeight,
                scrollTop: container.scrollTop,
                scrollHeight: container.scrollHeight,
                firstLogicalId: first?.logicalId ?? null,
                firstAbsRow: first?.absoluteRow ?? null,
                lastAbsRow: rendered.length > 0 ? rendered[rendered.length - 1].absoluteRow : null,
                firstRowTopRel: rowRect ? rowRect.top - containerRect.top : null,
                expectedTopRel: first ? 10 + first.absoluteRow * 32 - container.scrollTop : null,
                windowTransform: transform,
                windowTransformY: transformMatch ? Number(transformMatch[1]) : null,
                spacerHeight: spacer?.style?.height ?? null,
                cachedRows: typeof view.getCachedRowCount === 'function' ? view.getCachedRowCount() : null,
                containers: view.containers?.size ?? null,
                rootChildCount: view.containers?.get(view.getRootContainerId?.())?.childCount ?? null,
                lastTotalHeight: view.lastTotalHeight ?? null,
                domRowCount: document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header').length
            };
        }"""
    )


def assert_geometry_aligned(geometry, label):
    assert geometry is not None, f"{label}: geometry metrics unavailable"
    assert geometry["firstRowTopRel"] is not None, geometry
    assert geometry["firstAbsRow"] is not None, geometry
    delta = abs(geometry["firstRowTopRel"] - geometry["expectedTopRel"])
    assert delta <= 1.5, f"{label}: painted row top {geometry['firstRowTopRel']} vs expected {geometry['expectedTopRel']} (delta {delta})"
    # CSSOM serializes very large translateY values in exponential notation with rounding; the painted rect delta is authoritative.
    assert isinstance(geometry["windowTransform"], str) and geometry["windowTransform"].startswith("translateY("), geometry
    return {"label": label, **geometry, "alignmentDelta": round(delta, 3)}


def tag_visible_rows(page):
    return page.evaluate(
        """() => {
            const rows = [...document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header')];
            globalThis.__rowElements = new Map(rows.map(el => [el.dataset.id, el]));
            globalThis.__rowSnapshot = new Map(rows.map(el => [el.dataset.id, {
                title: el.querySelector?.('.tab-title')?.textContent ?? null,
                url: el.getAttribute?.('title') ?? null,
                className: el.className
            }]));
            return { count: rows.length, ids: rows.map(el => el.dataset.id) };
        }"""
    )


def identity_check(page):
    return page.evaluate(
        """() => {
            const map = globalThis.__rowElements;
            const rows = [...document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header')];
            const same = [];
            const recreated = [];
            for (const el of rows) {
                if (map.get(el.dataset.id) === el) same.push(el.dataset.id);
                else recreated.push(el.dataset.id);
            }
            return { sameCount: same.length, recreated, ids: rows.map(el => el.dataset.id) };
        }"""
    )


def install_observer(page):
    page.evaluate(
        """() => {
            globalThis.__mutations = [];
            globalThis.__observer?.disconnect();
            const windowEl = document.getElementById('tabs-virtual-window');
            const observer = new MutationObserver(records => {
                for (const record of records) {
                    const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                    const row = target?.closest?.('.tab-item, .group-header');
                    const hasRowNode = nodes => [...nodes].some(node => node.nodeType === 1 && (
                        node.matches?.('.tab-item, .group-header') || node.querySelector?.('.tab-item, .group-header')
                    ));
                    globalThis.__mutations.push({
                        type: record.type,
                        attributeName: record.attributeName ?? null,
                        targetId: row?.dataset?.id ?? null,
                        addedRowNode: hasRowNode(record.addedNodes),
                        removedRowNode: hasRowNode(record.removedNodes)
                    });
                }
            });
            observer.observe(windowEl, { subtree: true, childList: true, characterData: true, attributes: true });
            globalThis.__observer = observer;
        }"""
    )


def take_mutations(page):
    return page.evaluate(
        """() => {
            const records = globalThis.__mutations.splice(0);
            globalThis.__observer?.takeRecords?.().forEach(record => {
                const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                const row = target?.closest?.('.tab-item, .group-header');
                records.push({ type: record.type, targetId: row?.dataset?.id ?? null, attributeName: record.attributeName ?? null, addedRowNode: false, removedRowNode: false });
            });
            return records;
        }"""
    )


def next_frames(page, count=2):
    page.evaluate(
        """count => new Promise(resolve => {
            let remaining = count;
            function step() { if (--remaining <= 0) resolve(); else requestAnimationFrame(step); }
            requestAnimationFrame(step);
        })""",
        count,
    )


def run_flow(context, artifacts, extension, executable, db_name):
    evidence = {
        "extension": str(extension),
        "isolated_profile": None,
        "flows": [],
        "static_checks": {},
    }
    page_errors = []
    page_console = []
    page = None
    groups_page = None
    groups_scroll_page = None
    try:
        evidence["static_checks"]["sent_message_types"] = read_source_checks()
        init_script = (
            TEST_INIT_SCRIPT
            .replace("__TEST_WINDOW_ID__", str(TEST_WINDOW_ID))
            .replace("__SESSION_ID__", json.dumps(SESSION_ID))
            .replace("__SESSION_NAME__", json.dumps(SESSION_NAME))
            .replace("__GROUP_SESSION_ID__", json.dumps(GROUP_SESSION_ID))
            .replace("__GROUP_SESSION_NAME__", json.dumps(GROUP_SESSION_NAME))
            .replace("__GROUP_COUNT__", str(GROUP_COUNT))
            .replace("__CHILDREN_PER_GROUP__", str(CHILDREN_PER_GROUP))
            .replace("__TOTAL_ITEMS__", str(TOTAL_ITEMS))
            .replace("__DB_NAME__", json.dumps(db_name))
        )
        context.add_init_script(init_script)
        worker = (context.service_workers or [None])[0]
        if worker is None:
            worker = context.wait_for_event("serviceworker")
        extension_id = urlparse(worker.url).netloc
        evidence["extension_id"] = extension_id
        page = context.new_page()
        page.set_default_timeout(60000)
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        page.on("console", lambda message: page_console.append({"type": message.type, "text": message.text}))
        page.goto(f"chrome-extension://{extension_id}/sidebar.html")
        page.bring_to_front()
        page.wait_for_function(
            """() => {
                const container = document.getElementById('tabs-container');
                return Boolean(
                    container &&
                    container.dataset.totalRows === '50000' &&
                    document.querySelectorAll('#tabs-container .tab-item').length > 0
                );
            }""",
            timeout=60000,
        )

        # 1. Initial bounded render from real IndexedDB pages.
        initial = dom_metrics(page)
        assert initial["coreError"] is None, initial["coreError"]
        assert initial["totalRowsAttr"] == "50000", initial["totalRowsAttr"]
        assert initial["scrollHeight"] == TOTAL_ITEMS * ROW_HEIGHT + 2 * PADDING_Y, initial["scrollHeight"]
        visible_cap = math.ceil(initial["clientHeight"] / ROW_HEIGHT) + 1
        dom_bound = visible_cap + 2 * OVERSCAN
        assert dom_bound <= 120, f"unexpected large viewport bound {dom_bound}"
        assert initial["domRowCount"] <= dom_bound, initial["domRowCount"]
        assert initial["domRowCount"] == initial["windowChildCount"], (initial["domRowCount"], initial["windowChildCount"])
        assert initial["firstId"] == "big-0", initial["firstId"]
        assert initial["getSubTreeCalls"] == 0, initial["getSubTreeCalls"]
        assert initial["emptyHidden"] is True
        assert initial["activeIds"] == ["big-0"], initial["activeIds"]
        assert len(initial["pages"]) >= 1, initial["pages"]
        assert all((page_call["limit"] or 0) <= 200 for page_call in initial["pages"]), initial["pages"]
        assert initial["pages"][0]["limit"] == 100, initial["pages"][0]
        assert all(call.get("limit", 0) <= 200 for call in initial["containerCalls"]), initial["containerCalls"]
        initial_geometry = assert_geometry_aligned(geometry_metrics(page), "initial")
        assert initial_geometry["firstAbsRow"] == 0, initial_geometry
        assert initial_geometry["cachedRows"] == 100, initial_geometry
        assert initial_geometry["lastTotalHeight"] == TOTAL_ITEMS * ROW_HEIGHT + 2 * PADDING_Y, initial_geometry

        evidence["flows"].append({
            "name": "initial-50k-bounded-render",
            "clientHeight": initial["clientHeight"],
            "scrollHeight": initial["scrollHeight"],
            "domRowCount": initial["domRowCount"],
            "domBound": dom_bound,
            "visibleCap": visible_cap,
            "pages": initial["pages"],
            "containerCalls": len(initial["containerCalls"]),
            "firstId": initial["firstId"],
            "geometry": initial_geometry,
        })

        # 2. Single tab metadata change patches exactly one rendered row, no sibling DOM recreation.
        tag_visible_rows(page)
        before_title = page.locator('#tabs-container .tab-item[data-id="big-5"] .tab-title').text_content()
        assert before_title == "Big 5", before_title
        install_observer(page)
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                const receipt = await core.repository.updateTabMetadata('big-5', {
                    title: 'Renamed single row',
                    url: 'https://big.test/5-renamed'
                });
                await receipt.materialized;
            }"""
        )
        next_frames(page, 2)
        page.wait_for_function(
            """() => document.querySelector('#tabs-container .tab-item[data-id="big-5"] .tab-title')?.textContent === 'Renamed single row'""",
            timeout=5000,
        )
        after_metrics = dom_metrics(page)
        after_identity = identity_check(page)
        title_mutations = take_mutations(page)
        assert after_identity["recreated"] == [], after_identity
        assert after_identity["sameCount"] == after_metrics["domRowCount"], (after_identity, after_metrics["domRowCount"])
        assert after_metrics["domRowCount"] <= dom_bound
        assert after_metrics["deltas"][-1]["upserts"] == 1
        assert title_mutations, "metadata update produced no DOM mutation"
        assert all(m["targetId"] == "big-5" for m in title_mutations), title_mutations
        assert not any(m["addedRowNode"] or m["removedRowNode"] for m in title_mutations), title_mutations
        new_title = page.locator('#tabs-container .tab-item[data-id="big-5"] .tab-title').text_content()
        new_url = page.locator('#tabs-container .tab-item[data-id="big-5"]').get_attribute("title")
        assert new_title == "Renamed single row", new_title
        assert new_url == "https://big.test/5-renamed", new_url
        assert page.locator('#tabs-container .tab-item[data-id="big-0"] .tab-title').text_content() == "Big 0"
        assert page.locator('#tabs-container .tab-item[data-id="big-6"] .tab-title').text_content() == "Big 6"
        evidence["flows"].append({
            "name": "single-row-metadata-patch",
            "domRowCount": after_metrics["domRowCount"],
            "siblingsPreserved": after_identity["sameCount"],
            "mutationCount": len(title_mutations),
            "mutationTargets": sorted({m["targetId"] for m in title_mutations}),
        })

        # 3. Active switch highlights only old and new row; selection and keyboard cursor stay distinct.
        tag_visible_rows(page)
        install_observer(page)
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                const activeReceipt = await core.repository.setLastActiveLogical(core.sessionId, 'big-5');
                await activeReceipt.materialized;
            }"""
        )
        next_frames(page, 2)
        active_metrics = dom_metrics(page)
        active_identity = identity_check(page)
        active_mutations = take_mutations(page)
        assert active_metrics["activeIds"] == ["big-5"], active_metrics["activeIds"]
        assert active_identity["recreated"] == [], active_identity
        assert active_metrics["domRowCount"] <= dom_bound
        assert active_mutations, "active switch produced no DOM mutation"
        assert {m["targetId"] for m in active_mutations}.issubset({"big-0", "big-5"}), active_mutations
        assert not any(m["addedRowNode"] or m["removedRowNode"] for m in active_mutations), active_mutations
        # Selection changes only the selected row, not the active highlight.
        page.locator('#tabs-container .tab-item[data-id="big-2"]').click(modifiers=["Control"])
        selected_metrics = dom_metrics(page)
        assert selected_metrics["activeIds"] == ["big-5"], selected_metrics["activeIds"]
        assert page.locator('#tabs-container .tab-item[data-id="big-2"]').evaluate("el => el.classList.contains('selected')") is True
        assert page.locator('#tabs-container .tab-item[data-id="big-2"]').evaluate("el => el.classList.contains('active-live')") is False
        page.locator('#tabs-container .tab-item[data-id="big-2"]').click(modifiers=["Control"])
        evidence["flows"].append({
            "name": "active-highlight-2-row-patch",
            "activeIds": active_metrics["activeIds"],
            "mutationTargets": sorted({m["targetId"] for m in active_mutations}),
            "siblingsPreserved": active_identity["sameCount"],
        })

        # 4. Live-change delta (attach/detach) patches only the affected row.
        tag_visible_rows(page)
        install_observer(page)
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                const attach = await core.repository.attachLive({
                    nativeTabId: 71001,
                    windowId: core.windowId,
                    nativeGroupId: -1,
                    lastKnownUrl: 'https://big.test/3',
                    lastKnownTitle: 'Big 3',
                    lastKnownIndex: 3
                }, 'big-3');
                await attach.materialized;
            }"""
        )
        next_frames(page, 2)
        page.wait_for_function("""() => document.querySelector('#tabs-container .tab-item[data-id="big-3"]')?.classList.contains('live') === true""", timeout=5000)
        attach_identity = identity_check(page)
        attach_mutations = take_mutations(page)
        attach_metrics = dom_metrics(page)
        assert attach_identity["recreated"] == [], attach_identity
        assert attach_metrics["liveIds"] == ["big-3"], attach_metrics["liveIds"]
        assert attach_mutations and all(m["targetId"] == "big-3" for m in attach_mutations), attach_mutations
        assert not any(m["addedRowNode"] or m["removedRowNode"] for m in attach_mutations), attach_mutations
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                const detach = await core.repository.detachLive(71001, { expectedLogicalId: 'big-3' });
                await detach.materialized;
            }"""
        )
        next_frames(page, 2)
        page.wait_for_function("""() => document.querySelector('#tabs-container .tab-item[data-id="big-3"]')?.classList.contains('logical') === true""", timeout=5000)
        detach_identity = identity_check(page)
        detach_mutations = take_mutations(page)
        detach_metrics = dom_metrics(page)
        assert detach_identity["recreated"] == [], detach_identity
        assert detach_metrics["liveIds"] == [], detach_metrics["liveIds"]
        assert detach_mutations and all(m["targetId"] == "big-3" for m in detach_mutations), detach_mutations
        assert not any(m["addedRowNode"] or m["removedRowNode"] for m in detach_mutations), detach_mutations
        evidence["flows"].append({
            "name": "live-change-single-row-patch",
            "attachedLiveIds": attach_metrics["liveIds"],
            "detachedLiveIds": detach_metrics["liveIds"],
            "attachMutationTargets": sorted({m["targetId"] for m in attach_mutations}),
            "detachMutationTargets": sorted({m["targetId"] for m in detach_mutations}),
        })

        # 5. Explicit logical deletion removes only that row.
        tag_visible_rows(page)
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                const receipt = await core.repository.deleteNodes(['big-4']);
                await receipt.materialized;
            }"""
        )
        next_frames(page, 2)
        page.wait_for_function("""() => !document.querySelector('#tabs-container .tab-item[data-id="big-4"]')""", timeout=5000)
        delete_identity = identity_check(page)
        delete_metrics = dom_metrics(page)
        delete_geometry = geometry_metrics(page)
        assert "big-4" not in delete_metrics["ids"]
        assert delete_identity["recreated"] == [], delete_identity
        assert delete_metrics["domRowCount"] <= dom_bound
        assert delete_geometry["rootChildCount"] == TOTAL_ITEMS - 1, delete_geometry
        assert delete_geometry["lastTotalHeight"] == (TOTAL_ITEMS - 1) * ROW_HEIGHT + 2 * PADDING_Y, delete_geometry
        assert delete_metrics["scrollHeight"] == (TOTAL_ITEMS - 1) * ROW_HEIGHT + 2 * PADDING_Y, delete_metrics["scrollHeight"]
        evidence["flows"].append({
            "name": "delete-row-only",
            "domRowCount": delete_metrics["domRowCount"],
            "siblingsPreserved": delete_identity["sameCount"],
            "rootChildCount": delete_geometry["rootChildCount"],
            "lastTotalHeight": delete_geometry["lastTotalHeight"],
            "scrollHeight": delete_metrics["scrollHeight"],
        })

        # 6. Search/Live Only rerun: second request carries liveOnly=true and a fresh token, stale results filtered out.
        page.evaluate(
            """async () => {
                const core = await window.__coreReady;
                for (const [nativeTabId, logicalId] of [[72001, 'big-1'], [72003, 'big-3']]) {
                    const index = Number(logicalId.split('-')[1]);
                    const receipt = await core.repository.attachLive({
                        nativeTabId,
                        windowId: core.windowId,
                        nativeGroupId: -1,
                        lastKnownIndex: index,
                        lastKnownUrl: `https://big.test/${index}`,
                        lastKnownTitle: `Big ${index}`
                    }, logicalId);
                    await receipt.materialized;
                }
            }"""
        )
        next_frames(page, 2)
        search_requests_before = page.evaluate("() => window.__core.transportLog.searchRequests.length")
        page.locator('#search-input').fill('Big')
        page.wait_for_function("() => window.__core.transportLog.searchRequests.length >= 1", timeout=10000)
        page.wait_for_function(
            "() => window.__sidebarTestView?.isSearchActive() === true && window.__sidebarTestView.getSearchResults().length === 4",
            timeout=10000,
        )
        first_search = page.evaluate("() => window.__core.transportLog.searchRequests.at(-1)")
        assert first_search["type"] == "SEARCH_LOGICAL_NODES", first_search
        assert first_search["query"] == "Big", first_search
        assert first_search["liveOnly"] is False, first_search
        assert first_search["containerId"] is None, first_search
        assert isinstance(first_search["searchToken"], int) and first_search["searchToken"] > 0, first_search
        assert (first_search["limit"] or 0) <= 200, first_search
        page.locator('#show-live-only-btn').click()
        page.wait_for_function("() => window.__core.transportLog.searchRequests.length >= 2", timeout=10000)
        page.wait_for_function(
            "() => window.__sidebarTestView?.isSearchActive() === true && window.__sidebarTestView.getSearchResults().length === 2",
            timeout=10000,
        )
        second_search = page.evaluate("() => window.__core.transportLog.searchRequests.at(-1)")
        assert second_search["liveOnly"] is True, second_search
        assert second_search["query"] == "Big", second_search
        assert isinstance(second_search["searchToken"], int) and second_search["searchToken"] > first_search["searchToken"], (first_search, second_search)
        live_search_results = page.evaluate("() => window.__sidebarTestView.getSearchResults().map(node => node.logicalId)")
        assert live_search_results == ["big-1", "big-3"], live_search_results
        assert page.evaluate("() => window.__sidebarTestView.searchState.activeLogicalId") is None
        page.locator('#search-next').click()
        page.wait_for_function(
            """() => document.querySelector('#tabs-container .tab-item.active-match[data-id="big-1"]') !== null""",
            timeout=10000,
        )
        active_search_id = page.evaluate("() => window.__sidebarTestView.searchState.activeLogicalId")
        assert active_search_id == "big-1", active_search_id
        # Reset Live Only and exit search; search-exit triggers one bounded viewport reload.
        page.locator('#show-live-only-btn').click()
        page.wait_for_function("() => window.__core.transportLog.searchRequests.length >= 3", timeout=10000)
        page.wait_for_function("() => window.__sidebarTestView?.getSearchResults().length === 4", timeout=10000)
        third_search = page.evaluate("() => window.__core.transportLog.searchRequests.at(-1)")
        assert third_search["liveOnly"] is False, third_search
        assert third_search["searchToken"] > second_search["searchToken"], third_search
        page.locator('#search-input').fill('')
        page.wait_for_function(
            "() => window.__sidebarTestView?.isSearchActive() === false && window.__sidebarTestView.getSearchQuery() === ''",
            timeout=10000,
        )
        next_frames(page, 2)
        assert page.evaluate("() => window.__core.transportLog.searchRequests.length") - search_requests_before == 3
        evidence["flows"].append({
            "name": "search-live-only-rerun",
            "requests": [
                {"liveOnly": first_search["liveOnly"], "searchToken": first_search["searchToken"], "limit": first_search["limit"], "containerId": first_search["containerId"]},
                {"liveOnly": second_search["liveOnly"], "searchToken": second_search["searchToken"], "limit": second_search["limit"]},
                {"liveOnly": third_search["liveOnly"], "searchToken": third_search["searchToken"], "limit": third_search["limit"]},
            ],
            "filteredResults": live_search_results,
            "activeSearchLogicalId": active_search_id,
        })

        # 7. Scroll jump to the middle issues cursor-bounded page requests and paints rows at their absolute coordinates.
        pre_middle = dom_metrics(page)
        pages_before_middle = len(pre_middle["pages"])
        container_calls_before_middle = len(pre_middle["containerCalls"])
        page.evaluate(
            """() => {
                const container = document.getElementById('tabs-container');
                container.scrollTop = 25000 * 32;
                container.dispatchEvent(new Event('scroll'));
            }"""
        )
        page.wait_for_function(
            r"""() => [...document.querySelectorAll('#tabs-container .tab-item')]
                .some(el => /^big-25\d{3}$/.test(el.dataset.id))""",
            timeout=20000,
        )
        page.wait_for_function("""() => document.getElementById('tabs-container').dataset.renderedRows === String(document.querySelectorAll('#tabs-container .tab-item').length)""", timeout=5000)
        next_frames(page, 2)
        middle = dom_metrics(page)
        middle_geometry = assert_geometry_aligned(geometry_metrics(page), "middle")
        assert middle["coreError"] is None, middle["coreError"]
        assert middle["domRowCount"] <= dom_bound, (middle["domRowCount"], dom_bound)
        assert middle["getSubTreeCalls"] == 0
        new_middle_pages = middle["pages"][pages_before_middle:]
        assert 1 <= len(new_middle_pages) <= 2, new_middle_pages
        assert all((p["limit"] or 0) <= 200 for p in new_middle_pages), new_middle_pages
        assert any(isinstance(p.get("afterLabel"), (int, float)) and p["afterLabel"] > 0 for p in new_middle_pages), new_middle_pages
        middle_ids = [int(item[4:]) for item in middle["ids"] if re.fullmatch(r"big-\d+", item or "")]
        assert any(24500 <= index <= 25500 for index in middle_ids), middle_ids
        assert 24000 <= middle_geometry["firstAbsRow"] <= 25100, middle_geometry
        assert middle_geometry["cachedRows"] <= 2000, middle_geometry
        assert len(middle["containerCalls"]) - container_calls_before_middle <= 2, middle["containerCalls"][container_calls_before_middle:]
        assert middle["logicalItemsMaxBatch"] <= 500
        evidence["flows"].append({
            "name": "middle-cursor-region-seek",
            "scrollTop": middle["scrollTop"],
            "domRowCount": middle["domRowCount"],
            "domBound": dom_bound,
            "newPageRequests": new_middle_pages,
            "sampleIds": middle["ids"][:3] + middle["ids"][-3:],
            "geometry": middle_geometry,
        })

        # 8. Scroll jump to bottom issues a bounded reverse page from the container end and keeps geometry aligned.
        pages_before_bottom = len(middle["pages"])
        page.evaluate(
            """() => {
                const container = document.getElementById('tabs-container');
                container.scrollTop = container.scrollHeight;
                container.dispatchEvent(new Event('scroll'));
            }"""
        )
        page.wait_for_function(
            """() => document.querySelector('#tabs-container .tab-item[data-id="big-49999"]') !== null""",
            timeout=20000,
        )
        next_frames(page, 2)
        bottom = dom_metrics(page)
        bottom_geometry = assert_geometry_aligned(geometry_metrics(page), "bottom")
        assert bottom["domRowCount"] <= dom_bound, (bottom["domRowCount"], dom_bound)
        assert bottom["getSubTreeCalls"] == 0
        new_bottom_pages = bottom["pages"][pages_before_bottom:]
        assert 1 <= len(new_bottom_pages) <= 2, new_bottom_pages
        assert all((p["limit"] or 0) <= 200 for p in new_bottom_pages), new_bottom_pages
        assert any(p["direction"] == "prev" for p in new_bottom_pages), new_bottom_pages
        bottom_ids = [int(item[4:]) for item in bottom["ids"] if re.fullmatch(r"big-\d+", item or "")]
        assert any(index >= 49950 for index in bottom_ids), bottom_ids
        assert bottom["logicalItemsMaxBatch"] <= 500
        assert bottom_geometry["cachedRows"] <= 2000, bottom_geometry
        evidence["flows"].append({
            "name": "bottom-reverse-cursor-seek",
            "scrollTop": bottom["scrollTop"],
            "domRowCount": bottom["domRowCount"],
            "domBound": dom_bound,
            "newPageRequests": new_bottom_pages,
            "maxId": max(bottom_ids) if bottom_ids else None,
            "geometry": bottom_geometry,
        })

        # 9. Group hydration cache cap: 100 groups x 20 children would be 2100 cached rows; budget must fetch at most
        # two visible group pages and keep the cache below maxCachedItems (2000).
        groups_page = context.new_page()
        groups_page.set_default_timeout(60000)
        groups_page.on("pageerror", lambda error: page_errors.append(str(error)))
        groups_page.on("console", lambda message: page_console.append({"type": message.type, "text": message.text}))
        groups_page.goto(f"chrome-extension://{extension_id}/sidebar.html?scenario=groups")
        groups_page.wait_for_function(
            """() => {
                const container = document.getElementById('tabs-container');
                return Boolean(
                    container &&
                    container.dataset.totalRows === '2100' &&
                    document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header').length > 0 &&
                    window.__sidebarTestView &&
                    window.__core
                );
            }""",
            timeout=60000,
        )
        group_metrics = dom_metrics(groups_page)
        group_geometry = geometry_metrics(groups_page)
        assert group_metrics["coreError"] is None, group_metrics["coreError"]
        group_visible_cap = math.ceil(group_metrics["clientHeight"] / ROW_HEIGHT) + 1
        group_dom_bound = group_visible_cap + 2 * OVERSCAN
        assert group_metrics["totalRowsAttr"] == str(GROUP_COUNT + GROUP_COUNT * CHILDREN_PER_GROUP), group_metrics["totalRowsAttr"]
        assert group_metrics["domRowCount"] <= group_dom_bound, (group_metrics["domRowCount"], group_dom_bound)
        assert group_geometry["cachedRows"] <= 2000, group_geometry
        assert group_geometry["cachedRows"] == GROUP_COUNT + 2 * CHILDREN_PER_GROUP, group_geometry
        assert group_geometry["containers"] <= 3, group_geometry
        group_pages = group_metrics["pages"]
        group_fetches = [p for p in group_pages if p["containerId"] != GROUP_SESSION_ID]
        assert 1 <= len(group_fetches) <= 2, group_fetches
        assert len(group_pages) <= 3, group_pages
        assert all((p["limit"] or 0) <= 200 for p in group_pages), group_pages
        assert group_metrics["getSubTreeCalls"] == 0
        groups_page.close()
        groups_page = None
        evidence["flows"].append({
            "name": "group-hydration-cache-cap",
            "domRowCount": group_metrics["domRowCount"],
            "domBound": group_dom_bound,
            "totalRowsAttr": group_metrics["totalRowsAttr"],
            "cachedRows": group_geometry["cachedRows"],
            "cacheCap": 2000,
            "containers": group_geometry["containers"],
            "pageRequests": group_pages,
            "groupFetches": len(group_fetches),
        })

        # 9b. Deep scroll in the same 100x20 grouped session: visible unhydrated groups must hydrate lazily,
        # painted rows align with the deep viewport, and the session never collapses to an "Empty Session" state.
        groups_scroll_page = context.new_page()
        groups_scroll_page.set_default_timeout(60000)
        groups_scroll_page.on("pageerror", lambda error: page_errors.append(str(error)))
        groups_scroll_page.on("console", lambda message: page_console.append({"type": message.type, "text": message.text}))
        groups_scroll_page.goto(f"chrome-extension://{extension_id}/sidebar.html?scenario=groups")
        groups_scroll_page.wait_for_function(
            """() => {
                const container = document.getElementById('tabs-container');
                return Boolean(container && container.dataset.totalRows === '2100' &&
                    document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header').length > 0 &&
                    window.__sidebarTestView && window.__core);
            }""",
            timeout=60000,
        )
        pre_scroll_metrics = dom_metrics(groups_scroll_page)
        pages_before_deep_scroll = len(pre_scroll_metrics["pages"])
        groups_scroll_page.evaluate(
            """() => {
                const container = document.getElementById('tabs-container');
                container.scrollTop = 1000 * 32;
                container.dispatchEvent(new Event('scroll'));
            }"""
        )
        groups_scroll_page.wait_for_function(
            """() => {
                const container = document.getElementById('tabs-container');
                const tabs = [...document.querySelectorAll('#tabs-container .tab-item')];
                return Boolean(container && container.dataset.totalRows === '2100' && tabs.length > 0 &&
                    tabs.some(el => /^grp-4[6-9]-c\\d+$/.test(el.dataset.id || '')) &&
                    document.getElementById('tabs-empty-state')?.hidden === true);
            }""",
            timeout=20000,
        )
        scrolled_group_metrics = dom_metrics(groups_scroll_page)
        scrolled_group_geometry = assert_geometry_aligned(geometry_metrics(groups_scroll_page), "groups deep scroll")
        scrolled_new_pages = scrolled_group_metrics["pages"][pages_before_deep_scroll:]
        assert scrolled_group_metrics["domRowCount"] <= group_dom_bound, (scrolled_group_metrics["domRowCount"], group_dom_bound)
        assert scrolled_group_geometry["cachedRows"] <= 2000, scrolled_group_geometry
        assert scrolled_group_geometry["containers"] <= 12, scrolled_group_geometry
        assert scrolled_group_metrics["emptyHidden"] is True, scrolled_group_metrics
        assert all((p.get("limit") or 0) <= 200 for p in scrolled_new_pages), scrolled_new_pages
        assert 1 <= len(scrolled_new_pages) <= 5, scrolled_new_pages
        assert scrolled_group_metrics["getSubTreeCalls"] == 0
        groups_scroll_page.close()
        groups_scroll_page = None
        evidence["flows"].append({
            "name": "group-deep-scroll-lazy-hydration",
            "domRowCount": scrolled_group_metrics["domRowCount"],
            "domBound": group_dom_bound,
            "cachedRows": scrolled_group_geometry["cachedRows"],
            "containers": scrolled_group_geometry["containers"],
            "groupFetchesDuringScroll": len(scrolled_new_pages),
            "firstRowAlignmentDelta": scrolled_group_geometry["alignmentDelta"],
            "processedIdsSample": [logical_id for logical_id in scrolled_group_metrics["ids"] if str(logical_id).startswith("grp-4")][:12],
        })

        # 10. Unbound push clears the view and exposes the explicit empty state without synthetic metadata.
        page.evaluate(
            """sessionId => {
                window.__pushSidebarMessage({
                    type: 'SESSION_META',
                    windowId: 991337,
                    sessionId,
                    sessionMeta: null
                });
            }""",
            SESSION_ID,
        )
        next_frames(page, 2)
        unbound = page.evaluate(
            """() => {
                const view = window.__sidebarTestView;
                const empty = document.getElementById('tabs-empty-state');
                return {
                    sessionId: view.getSessionId(),
                    cachedRows: view.getCachedRowCount(),
                    containers: view.containers.size,
                    domRowCount: document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header').length,
                    emptyHidden: empty?.hidden ?? null,
                    emptyText: empty?.textContent ?? null,
                    selectorValue: document.getElementById('session-selector')?.value ?? null
                };
            }"""
        )
        assert unbound["sessionId"] is None, unbound
        assert unbound["cachedRows"] == 0 and unbound["containers"] == 0, unbound
        assert unbound["domRowCount"] == 0, unbound
        assert unbound["emptyHidden"] is False, unbound
        assert re.search(r"No session active", unbound["emptyText"] or "") is not None, unbound
        assert unbound["selectorValue"] == "", unbound
        evidence["flows"].append({"name": "unbound-session-meta-clears-view", "domRowCount": 0, **unbound})

        # Global proofs across every request in the entire flow.
        final = dom_metrics(page)
        all_pages = final["pages"]
        all_container_calls = final["containerCalls"]
        assert all_pages and all((p["limit"] or 0) <= 200 for p in all_pages), all_pages
        assert all((call.get("limit") or 0) <= 200 for call in all_container_calls), all_container_calls
        assert final["getSubTreeCalls"] == 0
        assert final["logicalItemsMaxBatch"] == 0 and final["logicalItemsCalls"] == 0
        max_dom_rows = max(flow.get("domRowCount", 0) for flow in evidence["flows"])
        assert max_dom_rows <= dom_bound, (max_dom_rows, dom_bound)
        geometry_checks = [initial_geometry, middle_geometry, bottom_geometry, scrolled_group_geometry]
        assert all(check["alignmentDelta"] <= 1.5 for check in geometry_checks), geometry_checks
        evidence["summary"] = {
            "domRowBoundFormula": "ceil(clientHeight / 32) + 1 + 2 * overscan(20) + padding(10 top)",
            "domRowBound": dom_bound,
            "domRowsMaxObserved": max_dom_rows,
            "maxAllowedInBrief": 120,
            "paddingY": PADDING_Y,
            "totalHeightFormula": "totalRows * 32 + 2 * paddingY",
            "initialScrollHeight": initial["scrollHeight"],
            "initialCachedRows": initial_geometry["cachedRows"],
            "getSubTreeCalls": final["getSubTreeCalls"],
            "containerPageRequests": len(all_pages),
            "containerPageCallsMeasured": len(all_container_calls),
            "allPageLimitsAtMost200": all((p["limit"] or 0) <= 200 for p in all_pages),
            "maxLogicalItemsBatch": final["logicalItemsMaxBatch"],
            "logicalItemsCalls": final["logicalItemsCalls"],
            "deltaEnvelopesDelivered": len(final["deltas"]),
            "geometryChecks": [
                {"label": c["label"], "firstAbsRow": c["firstAbsRow"], "firstRowTopRel": c["firstRowTopRel"], "expectedTopRel": c["expectedTopRel"], "alignmentDelta": c["alignmentDelta"]}
                for c in geometry_checks
            ],
            "groupHydration": next(flow for flow in evidence["flows"] if flow["name"] == "group-hydration-cache-cap"),
            "searchLiveOnly": next(flow for flow in evidence["flows"] if flow["name"] == "search-live-only-rerun"),
            "deleteHeight": next(flow for flow in evidence["flows"] if flow["name"] == "delete-row-only"),
            "sentMessageTypes": evidence["static_checks"]["sent_message_types"],
        }
        assert max_dom_rows <= 120
        evidence["page_errors"] = page_errors
        evidence["page_console"] = page_console
        errors = [m for m in page_console if m["type"] == "error"]
        assert not page_errors, page_errors
        assert not errors, errors
        return evidence
    except Exception as error:
        evidence["failure"] = str(error)
        evidence["traceback"] = traceback.format_exc()
        evidence["page_errors"] = page_errors
        evidence["page_console"] = page_console
        if page is not None and not page.is_closed():
            try:
                evidence["final_metrics"] = dom_metrics(page)
            except Exception as metrics_error:
                evidence["final_metrics_error"] = str(metrics_error)
            try:
                page.screenshot(path=str(artifacts / "failure.png"))
            except Exception:
                pass
        raise
    finally:
        for open_page in (groups_page, groups_scroll_page):
            if open_page is not None and not open_page.is_closed():
                try:
                    open_page.close()
                except Exception:
                    pass
        (artifacts / "evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--executable-path", type=Path, default=None)
    args = parser.parse_args()
    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    base_dir = args.artifacts_dir if args.artifacts_dir else TEMP_OPENCODE / "verify-sidebar-core-deltas"
    if not base_dir.is_dir():
        parser.error("--artifacts-dir must already exist")
    artifacts = Path(tempfile.mkdtemp(prefix="sidebar-core-deltas-", dir=base_dir))
    profile = artifacts / "profile"
    extension = REPO_ROOT / "src"
    db_name = f"infinitabs-b3-sidebar-{int(time.time() * 1000)}-{os.getpid()}"
    print(f"Evidence/profile retained: {artifacts}", flush=True)
    executable = find_chromium_executable(args.executable_path)
    try:
        with sync_playwright() as playwright:
            context = playwright.chromium.launch_persistent_context(
                str(profile),
                headless=args.headless,
                channel="chromium",
                viewport={"width": 1100, "height": 800},
                executable_path=executable,
                ignore_default_args=["--disable-extensions"],
                args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            )
            context.set_default_timeout(60000)
            try:
                evidence = run_flow(context, artifacts, extension, executable, db_name)
                evidence["isolated_profile"] = str(profile)
                evidence["chromium"] = context.browser.version
                summary = evidence["summary"]
                print(
                    "PASS sidebar-core-deltas: "
                    f"DOM rows max {summary['domRowsMaxObserved']} <= bound {summary['domRowBound']} (<= 120); "
                    f"pages={summary['containerPageRequests']} allLimit<=200={summary['allPageLimitsAtMost200']}; "
                    f"getSubTreeCalls={summary['getSubTreeCalls']}; "
                    f"deltas={summary['deltaEnvelopesDelivered']}",
                    flush=True,
                )
                for flow in evidence["flows"]:
                    print(f"PASS flow/{flow['name']}", flush=True)
            finally:
                context.close()
    finally:
        pass


if __name__ == "__main__":
    main()

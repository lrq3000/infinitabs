"""Real Chromium proof for the bounded sidebar logical-row model and delta rendering.

What is real in this test:
- real unpacked extension loaded in an isolated persistent Chromium profile under %TEMP%\\opencode\\
- real chrome-extension://<id>/sidebar.html document, CSS, SidebarSessionView and VirtualTabsRenderer
- real IndexedDB database opened by LogicalStore with a synthetic 50,000-item logical session
- real LogicalRepository pages and real SessionEventBridge query/delta envelopes executed in the page
- real LOGICAL_NODES_CHANGED envelopes produced by repository mutations and delivered to the sidebar's listener

What is substituted:
- the Chrome runtime message hop from the sidebar to an as-yet-unmerged background router is replaced by the
  documented test seam (`__INFINITABS_SIDEBAR_TRANSPORT__`); the seam forwards Section 12 queries directly to the
  real in-page SessionEventBridge. MRU/workspace pushes use deterministic local responses so no live background state is touched.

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


TEST_INIT_SCRIPT = r"""
(() => {
  if (!globalThis.chrome?.runtime?.sendMessage || !globalThis.chrome?.runtime?.onMessage) return;
  if (!/(?:^|\/)sidebar\.html$/.test(globalThis.location?.pathname || '')) return;
  if (globalThis.__INFINITABS_CORE_TEST_INSTALLED__) return;
  globalThis.__INFINITABS_CORE_TEST_INSTALLED__ = true;

  const TEST_WINDOW_ID = __TEST_WINDOW_ID__;
  const SESSION_ID = __SESSION_ID__;
  const SESSION_NAME = __SESSION_NAME__;
  const TOTAL = __TOTAL_ITEMS__;
  const LABEL_GAP = 1048576;
  const DB_NAME = 'infinitabs-b3-sidebar-' + Date.now() + '-' + Math.random().toString(36).slice(2);

  const sidebarListeners = [];
  const originalAddListener = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
  chrome.runtime.onMessage.addListener = function(listener, ...rest) {
    if (typeof listener === 'function') sidebarListeners.push(listener);
    return originalAddListener(listener, ...rest);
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
      direction: message?.direction ?? null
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
        getWindowToSession: () => ({ [TEST_WINDOW_ID]: SESSION_ID }),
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
          return { matches: [], nextCursor: null, searchToken: message.searchToken ?? null };
        }
        if (type === 'GET_WORKSPACE_HISTORY') return { history: [], favorites: [] };
        if (type === 'CHECK_CRASH_STATUS') return { crashed: false };
        return { success: true };
      };
      const core = {
        store, pipeline, repository, bridge, sessionId: SESSION_ID, windowId: TEST_WINDOW_ID,
        total: TOTAL, transportLog, containerCalls, handleRequest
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


def run_flow(context, artifacts, extension, executable):
    evidence = {
        "extension": str(extension),
        "isolated_profile": None,
        "flows": [],
        "static_checks": {},
    }
    page_errors = []
    page_console = []
    page = None
    try:
        evidence["static_checks"]["sent_message_types"] = read_source_checks()
        init_script = (
            TEST_INIT_SCRIPT
            .replace("__TEST_WINDOW_ID__", str(TEST_WINDOW_ID))
            .replace("__SESSION_ID__", json.dumps(SESSION_ID))
            .replace("__SESSION_NAME__", json.dumps(SESSION_NAME))
            .replace("__TOTAL_ITEMS__", str(TOTAL_ITEMS))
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
        assert initial["scrollHeight"] >= TOTAL_ITEMS * ROW_HEIGHT, initial["scrollHeight"]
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
        assert "big-4" not in delete_metrics["ids"]
        assert delete_identity["recreated"] == [], delete_identity
        assert delete_metrics["domRowCount"] <= dom_bound
        evidence["flows"].append({
            "name": "delete-row-only",
            "domRowCount": delete_metrics["domRowCount"],
            "siblingsPreserved": delete_identity["sameCount"],
        })

        # 6. Scroll jump to the middle issues cursor-bounded page requests, no full scan.
        pages_before_middle = len(delete_metrics["pages"])
        container_calls_before_middle = len(delete_metrics["containerCalls"])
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
        middle = dom_metrics(page)
        assert middle["coreError"] is None, middle["coreError"]
        assert middle["domRowCount"] <= dom_bound, (middle["domRowCount"], dom_bound)
        assert middle["getSubTreeCalls"] == 0
        new_middle_pages = middle["pages"][pages_before_middle:]
        assert 1 <= len(new_middle_pages) <= 2, new_middle_pages
        assert all((p["limit"] or 0) <= 200 for p in new_middle_pages), new_middle_pages
        assert any(isinstance(p.get("afterLabel"), (int, float)) and p["afterLabel"] > 0 for p in new_middle_pages), new_middle_pages
        middle_ids = [int(item[4:]) for item in middle["ids"] if re.fullmatch(r"big-\d+", item or "")]
        assert any(24500 <= index <= 25500 for index in middle_ids), middle_ids
        assert len(middle["containerCalls"]) - container_calls_before_middle <= 2, middle["containerCalls"][container_calls_before_middle:]
        assert middle["logicalItemsMaxBatch"] <= 500
        evidence["flows"].append({
            "name": "middle-cursor-region-seek",
            "scrollTop": middle["scrollTop"],
            "domRowCount": middle["domRowCount"],
            "domBound": dom_bound,
            "newPageRequests": new_middle_pages,
            "sampleIds": middle["ids"][:3] + middle["ids"][-3:],
        })

        # 7. Scroll jump to bottom issues a bounded reverse page from the container end.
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
        assert bottom["domRowCount"] <= dom_bound, (bottom["domRowCount"], dom_bound)
        assert bottom["getSubTreeCalls"] == 0
        new_bottom_pages = bottom["pages"][pages_before_bottom:]
        assert 1 <= len(new_bottom_pages) <= 2, new_bottom_pages
        assert all((p["limit"] or 0) <= 200 for p in new_bottom_pages), new_bottom_pages
        assert any(p["direction"] == "prev" for p in new_bottom_pages), new_bottom_pages
        bottom_ids = [int(item[4:]) for item in bottom["ids"] if re.fullmatch(r"big-\d+", item or "")]
        assert any(index >= 49950 for index in bottom_ids), bottom_ids
        assert bottom["logicalItemsMaxBatch"] <= 500
        evidence["flows"].append({
            "name": "bottom-reverse-cursor-seek",
            "scrollTop": bottom["scrollTop"],
            "domRowCount": bottom["domRowCount"],
            "domBound": dom_bound,
            "newPageRequests": new_bottom_pages,
            "maxId": max(bottom_ids) if bottom_ids else None,
        })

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
        evidence["summary"] = {
            "domRowBoundFormula": "ceil(clientHeight / 32) + 1 + 2 * overscan(20)",
            "domRowBound": dom_bound,
            "domRowsMaxObserved": max_dom_rows,
            "maxAllowedInBrief": 120,
            "getSubTreeCalls": final["getSubTreeCalls"],
            "containerPageRequests": len(all_pages),
            "containerPageCallsMeasured": len(all_container_calls),
            "allPageLimitsAtMost200": all((p["limit"] or 0) <= 200 for p in all_pages),
            "maxLogicalItemsBatch": final["logicalItemsMaxBatch"],
            "logicalItemsCalls": final["logicalItemsCalls"],
            "deltaEnvelopesDelivered": len(final["deltas"]),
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
                evidence = run_flow(context, artifacts, extension, executable)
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

"""Real-extension scroll regression; retains its isolated profile and evidence.

Run: python -B test/verify_sidebar_autoscroll.py --headless --artifacts-dir <existing-temp-dir>
Requires the existing Python Playwright/Chromium installation. Never uses a personal browser profile or mocks Chrome APIs.
"""

import argparse
import json
import re
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright
from verify_active_tab_reload import ActiveTabReloadCheck


# Lane B3 runs against the unmerged legacy background, so this test-only extension page shim translates the
# real background's full-state STATE_UPDATED pushes into bounded logical queries/deltas for the sidebar.
# Every command (focus/unmount/delete/move) still forwards to the real background and uses real bookmarks/native tabs.
SIDEBAR_PROTOCOL_SHIM = r"""
(() => {
  if (!globalThis.chrome?.runtime?.sendMessage || !globalThis.chrome?.runtime?.onMessage) return;
  if (!/(?:^|\/)sidebar\.html$/.test(globalThis.location?.pathname || '')) return;
  if (globalThis.__INFINITABS_SIDEBAR_BRIDGE_SHIM__) return;
  globalThis.__INFINITABS_SIDEBAR_BRIDGE_SHIM__ = true;
  const LABEL_GAP = 1048576;
  const MAX_LABEL = Number.MAX_SAFE_INTEGER;
  const originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
  const originalAddListener = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
  const listeners = new Set();
  let mirror = null;
  let sidebarWindowId = null;
  let queue = Promise.resolve();
  const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const enqueue = task => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  const parseGroupTitle = fullTitle => {
    const match = /^(.*?) \[([a-z]+)\]$/.exec(fullTitle || '');
    return match ? { name: match[1].trim(), color: match[2].toLowerCase() } : { name: fullTitle || 'Group', color: 'grey' };
  };
  function dispatch(message) {
    for (const listener of [...listeners]) {
      try { listener(message, {}, () => {}); } catch (error) { console.error('[sidebar shim listener]', error); }
    }
  }
  function contentKey(node) {
    return JSON.stringify({
      kind: node.kind,
      containerId: node.containerId,
      label: node.label,
      url: node.url ?? null,
      title: node.title ?? null,
      name: node.name ?? null,
      color: node.color ?? null,
      childCount: node.childCount ?? 0,
      logicalTabCount: node.logicalTabCount ?? 0,
      liveTabIds: node.kind === 'tab' ? node.liveTabIds : null
    });
  }
  function assignLabels(desiredIds, previousLabels) {
    const labels = new Map(previousLabels ? [...previousLabels] : []);
    for (const id of [...labels.keys()]) if (!desiredIds.includes(id)) labels.delete(id);
    if (!desiredIds.some(id => labels.has(id))) {
      desiredIds.forEach((id, index) => labels.set(id, (index + 1) * LABEL_GAP));
      return labels;
    }
    let index = 0;
    while (index < desiredIds.length) {
      if (labels.has(desiredIds[index])) { index += 1; continue; }
      const start = index;
      while (index < desiredIds.length && !labels.has(desiredIds[index])) index += 1;
      const end = index - 1;
      const count = end - start + 1;
      const leftLabel = start > 0 ? labels.get(desiredIds[start - 1]) : null;
      const rightLabel = index < desiredIds.length ? labels.get(desiredIds[index]) : null;
      if (leftLabel !== null && rightLabel !== null && rightLabel - leftLabel >= count + 1) {
        const step = Math.floor((rightLabel - leftLabel) / (count + 1));
        for (let m = 1; m <= count; m += 1) labels.set(desiredIds[start + m - 1], leftLabel + m * step);
      } else if (leftLabel !== null) {
        for (let m = 1; m <= count; m += 1) labels.set(desiredIds[start + m - 1], Math.min(MAX_LABEL, leftLabel + m * LABEL_GAP));
      } else if (rightLabel !== null) {
        const step = Math.max(1, Math.floor(rightLabel / (count + 1)));
        for (let m = 1; m <= count; m += 1) labels.set(desiredIds[start + m - 1], Math.max(1, rightLabel - (count - m + 1) * step));
      } else {
        for (let m = 1; m <= count; m += 1) labels.set(desiredIds[start + m - 1], m * LABEL_GAP);
      }
    }
    return labels;
  }
  function buildMirrorFromLegacy(session, previous) {
    const sameSession = Boolean(previous && previous.sessionId === session.sessionId);
    const labelMaps = sameSession ? new Map(previous.labelMaps) : new Map();
    const legacyIds = new Map();
    const descriptors = new Map();
    const groups = session.groups || {};
    const logicalTabs = Array.isArray(session.logicalTabs) ? session.logicalTabs : [];
    const tabInternalId = tab => tab.bookmarkId !== undefined && tab.bookmarkId !== null ? `bm:${tab.bookmarkId}` : `tab:${tab.url || tab.logicalId}`;
    for (const tab of logicalTabs) {
      const internalId = tabInternalId(tab);
      legacyIds.set(internalId, tab.logicalId);
      descriptors.set(internalId, {
        logicalId: internalId,
        sessionId: session.sessionId,
        kind: 'tab',
        containerId: tab.groupId || session.sessionId,
        label: 0,
        revision: 1,
        url: tab.url || tab.lastSavedUrl || '',
        title: tab.title || tab.lastSavedTitle || tab.url || '',
        liveTabIds: Array.isArray(tab.liveTabIds) ? [...tab.liveTabIds] : [],
        ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {})
      });
    }
    for (const group of Object.values(groups)) {
      const display = parseGroupTitle(group.title || 'Group');
      const childTabs = logicalTabs.filter(tab => tab.groupId === group.groupId)
        .sort((left, right) => (left.indexInGroup ?? 0) - (right.indexInGroup ?? 0));
      descriptors.set(group.groupId, {
        logicalId: group.groupId,
        sessionId: session.sessionId,
        kind: 'group',
        containerId: session.sessionId,
        label: 0,
        revision: 1,
        name: display.name,
        color: display.color,
        childCount: childTabs.length,
        logicalTabCount: childTabs.length
      });
      legacyIds.set(group.groupId, group.groupId);
    }
    const rootEntries = [];
    for (const group of Object.values(groups)) {
      rootEntries.push({ kind: 'group', id: group.groupId, index: Number.isFinite(group.indexInSession) ? group.indexInSession : 0 });
    }
    for (const tab of logicalTabs) {
      if (tab.groupId) continue;
      rootEntries.push({ kind: 'tab', id: tabInternalId(tab), index: Number.isFinite(tab.indexInSession) ? tab.indexInSession : 0 });
    }
    rootEntries.sort((left, right) => left.index - right.index || (left.kind === 'group' ? -1 : 1));
    const orderByContainer = new Map();
    orderByContainer.set(session.sessionId, rootEntries.map(entry => entry.id));
    for (const group of Object.values(groups)) {
      const childIds = logicalTabs.filter(tab => tab.groupId === group.groupId)
        .sort((left, right) => (left.indexInGroup ?? left.indexInSession ?? 0) - (right.indexInGroup ?? right.indexInSession ?? 0))
        .map(tabInternalId);
      orderByContainer.set(group.groupId, childIds);
    }
    const containers = new Map();
    for (const [containerId, ids] of orderByContainer) {
      const labels = assignLabels(ids, labelMaps.get(containerId));
      labelMaps.set(containerId, labels);
      containers.set(containerId, ids);
      for (const id of ids) {
        const node = descriptors.get(id);
        if (node) node.label = labels.get(id) ?? LABEL_GAP;
      }
    }
    const nodes = new Map();
    for (const node of descriptors.values()) {
      const old = sameSession ? previous.nodes.get(node.logicalId) : null;
      node.revision = old ? (contentKey(old) === contentKey(node) ? old.revision : old.revision + 1) : 1;
      nodes.set(node.logicalId, node);
    }
    let activeId = null;
    if (session.lastActiveLogicalTabId) {
      const activeTab = logicalTabs.find(tab => tab.logicalId === session.lastActiveLogicalTabId);
      if (activeTab) activeId = tabInternalId(activeTab);
    }
    return {
      sessionId: session.sessionId,
      windowId: session.windowId ?? (previous ? previous.windowId : sidebarWindowId),
      name: session.name ?? '',
      activeId,
      nodes,
      containers,
      labelMaps,
      legacyIds,
      logicalTabCount: logicalTabs.length,
      rootItemCount: rootEntries.length
    };
  }
  function computeDelta(previous, next) {
    const upserts = [];
    const moved = [];
    const deleted = [];
    const liveChanges = [];
    for (const [id, node] of next.nodes) {
      const old = previous.nodes.get(id);
      if (!old) { upserts.push(node); continue; }
      const oldKey = contentKey(old);
      const newKey = contentKey(node);
      if (oldKey !== newKey) upserts.push(node);
      if (old.kind === 'tab' && JSON.stringify(old.liveTabIds) !== JSON.stringify(node.liveTabIds)) {
        liveChanges.push({ logicalId: id, liveTabIds: [...node.liveTabIds], revision: node.revision });
      }
    }
    for (const [id, old] of previous.nodes) {
      if (!next.nodes.has(id)) deleted.push({ logicalId: id, revision: (old.revision || 0) + 1 });
    }
    const containerIds = new Set([...previous.containers.keys(), ...next.containers.keys()]);
    for (const containerId of containerIds) {
      const oldIds = previous.containers.get(containerId) || [];
      const newIds = next.containers.get(containerId) || [];
      if (JSON.stringify(oldIds) === JSON.stringify(newIds)) continue;
      for (let index = 0; index < newIds.length; index += 1) {
        if (oldIds[index] === newIds[index]) continue;
        const id = newIds[index];
        const node = next.nodes.get(id);
        if (!node) continue;
        const anchorLogicalId = index > 0 ? newIds[index - 1] : null;
        moved.push({ logicalId: id, containerId, anchorLogicalId, relation: anchorLogicalId ? 'after' : 'before', revision: node.revision });
      }
    }
    return { upserts, moved, deleted, liveChanges };
  }
  function dispatchDelta(previous, next) {
    if (!next) return;
    const windowId = sidebarWindowId ?? next.windowId;
    if (!previous || previous.sessionId !== next.sessionId) {
      dispatch({
        type: 'SESSION_META',
        windowId,
        sessionId: next.sessionId,
        sessionMeta: {
          sessionId: next.sessionId,
          name: next.name,
          lastActiveLogicalId: next.activeId,
          logicalTabCount: next.logicalTabCount,
          rootItemCount: next.rootItemCount
        }
      });
      return;
    }
    const delta = computeDelta(previous, next);
    const activeChanged = previous.activeId !== next.activeId;
    const nameChanged = previous.name !== next.name;
    if (!delta.upserts.length && !delta.moved.length && !delta.deleted.length && !delta.liveChanges.length && !activeChanged && !nameChanged) return;
    dispatch({
      type: 'LOGICAL_NODES_CHANGED',
      windowId,
      sessionId: next.sessionId,
      upserts: delta.upserts,
      moved: delta.moved,
      deleted: delta.deleted,
      liveChanges: delta.liveChanges,
      activeLogicalId: activeChanged ? next.activeId : null,
      sessionMeta: {
        name: next.name,
        lastActiveLogicalId: next.activeId,
        logicalTabCount: next.logicalTabCount
      }
    });
  }
  function makeMeta() {
    if (!mirror) return null;
    return {
      sessionId: mirror.sessionId,
      name: mirror.name,
      lastActiveLogicalId: mirror.activeId,
      logicalTabCount: mirror.logicalTabCount,
      rootItemCount: mirror.rootItemCount,
      activeNativeTabId: null
    };
  }
  function cloneNode(node) { return node ? clone(node) : null; }
  function buildPage(message) {
    const containerId = message.containerId;
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(message.limit) ? message.limit : 100));
    const ids = mirror.containers.get(containerId) || [];
    const items = ids.map(id => mirror.nodes.get(id)).filter(Boolean).sort((left, right) => left.label - right.label);
    const page = { containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: items.length };
    if (message.anchorLogicalId) {
      const anchorIndex = items.findIndex(item => item.logicalId === message.anchorLogicalId);
      if (anchorIndex !== -1) {
        const beforeTarget = Math.floor(limit / 2);
        const afterTarget = limit - 1 - beforeTarget;
        const start = Math.max(0, anchorIndex - beforeTarget);
        const end = Math.min(items.length, anchorIndex + 1 + afterTarget);
        page.items = items.slice(start, end);
        page.hasMoreBefore = start > 0;
        page.hasMoreAfter = end < items.length;
        return page;
      }
    }
    if (message.direction === 'prev') {
      if (message.beforeLabel === null || message.beforeLabel === undefined) {
        const start = Math.max(0, items.length - limit);
        page.items = items.slice(start);
        page.hasMoreBefore = start > 0;
        return page;
      }
      const filtered = items.filter(item => item.label < message.beforeLabel);
      page.items = filtered.slice(-limit);
      page.hasMoreBefore = filtered.length > page.items.length;
      page.hasMoreAfter = filtered.length < items.length;
      return page;
    }
    if (message.afterLabel !== null && message.afterLabel !== undefined) {
      const filtered = items.filter(item => item.label > message.afterLabel);
      page.items = filtered.slice(0, limit);
      page.hasMoreBefore = filtered.length < items.length;
      page.hasMoreAfter = filtered.length > page.items.length;
      return page;
    }
    page.items = items.slice(0, limit);
    page.hasMoreAfter = items.length > limit;
    return page;
  }
  function buildSearch(message) {
    const query = String(message.query || '').toLowerCase();
    const terms = [];
    const regex = /"([^"]+)"|(\S+)/g;
    let match;
    while ((match = regex.exec(query)) !== null) terms.push((match[1] || match[2]).toLowerCase());
    if (!mirror) return { matches: [], nextCursor: null, searchToken: message.searchToken ?? null };
    const orderedTabs = [];
    const rootIds = mirror.containers.get(mirror.sessionId) || [];
    for (const id of rootIds) {
      const node = mirror.nodes.get(id);
      if (!node) continue;
      if (node.kind === 'tab') orderedTabs.push(node);
      else {
        for (const childId of mirror.containers.get(id) || []) {
          const child = mirror.nodes.get(childId);
          if (child?.kind === 'tab') orderedTabs.push(child);
        }
      }
    }
    let matches = orderedTabs.filter(node => {
      if (message.liveOnly && !(node.liveTabIds?.length > 0)) return false;
      const text = `${node.title || ''}\n${node.url || ''}`.toLowerCase();
      return terms.length === 0 ? true : terms.some(term => text.includes(term));
    });
    const offset = message.cursor ? Math.max(0, Number(message.cursor) || 0) : 0;
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(message.limit) ? message.limit : 100));
    const pageMatches = matches.slice(offset, offset + limit).map(node => ({ ...clone(node), liveTabIds: [...(node.liveTabIds || [])] }));
    const nextCursor = offset + limit < matches.length ? String(offset + limit) : null;
    return { matches: pageMatches, nextCursor, searchToken: message.searchToken ?? null };
  }
  function internalToLegacy(logicalId) {
    if (logicalId === null || logicalId === undefined) return logicalId;
    return mirror?.legacyIds?.get(logicalId) ?? logicalId;
  }
  function mapLegacyMessage(message) {
    const copy = { ...message };
    if ('logicalId' in copy) copy.logicalId = internalToLegacy(copy.logicalId);
    if (Array.isArray(copy.logicalIds)) copy.logicalIds = copy.logicalIds.map(internalToLegacy);
    if ('targetLogicalId' in copy) copy.targetLogicalId = internalToLegacy(copy.targetLogicalId);
    if ('anchorLogicalId' in copy) copy.anchorLogicalId = internalToLegacy(copy.anchorLogicalId);
    if (Array.isArray(copy.logicalIdsToKeep)) copy.logicalIdsToKeep = copy.logicalIdsToKeep.map(internalToLegacy);
    return copy;
  }
  async function refreshMirror(windowId) {
    const response = await originalSendMessage({ type: 'GET_CURRENT_SESSION_STATE', windowId });
    const session = response?.session ?? null;
    if (!session) { mirror = null; return null; }
    mirror = buildMirrorFromLegacy(session, mirror);
    return mirror;
  }
  async function handleLegacyStateUpdated(message) {
    const windowId = message.windowId ?? sidebarWindowId;
    return enqueue(async () => {
      try {
        const previous = mirror;
        await refreshMirror(windowId);
        if (mirror) dispatchDelta(previous, mirror);
        else if (previous) dispatch({ type: 'SESSION_META', windowId, sessionId: previous.sessionId, sessionMeta: null });
      } catch (error) {
        console.warn('[sidebar shim] state update failed', error);
      }
    });
  }
  const shimTransport = async message => {
    if (!message || typeof message !== 'object') return originalSendMessage(message);
    if (message.type === 'GET_SESSION_META') {
      sidebarWindowId = message.windowId ?? sidebarWindowId;
      return enqueue(async () => {
        await refreshMirror(message.windowId ?? sidebarWindowId);
        return makeMeta();
      });
    }
    if (message.type === 'GET_SESSIONS_LIST') {
      const legacy = await originalSendMessage({ type: 'GET_SESSION_LIST' }).catch(() => null);
      const sessions = Array.isArray(legacy?.sessions) ? legacy.sessions.map(s => ({ ...s, logicalTabCount: s.logicalTabCount ?? 0 })) : [];
      return { sessions };
    }
    if (message.type === 'GET_CONTAINER_PAGE') {
      return enqueue(async () => {
        const page = buildPage(message);
        return { ...page, items: page.items.map(cloneNode) };
      });
    }
    if (message.type === 'GET_LOGICAL_ITEMS') {
      return enqueue(async () => ({
        items: (Array.isArray(message.logicalIds) ? message.logicalIds : [])
          .map(id => cloneNode(mirror?.nodes.get(id)))
          .filter(Boolean)
      }));
    }
    if (message.type === 'SEARCH_LOGICAL_NODES') {
      return enqueue(async () => buildSearch(message));
    }
    return originalSendMessage(mapLegacyMessage(message));
  };
  chrome.runtime.onMessage.addListener = function(listener) {
    listeners.add(listener);
    return originalAddListener((message, sender, sendResponse) => {
      if (message?.type === 'STATE_UPDATED') {
        void handleLegacyStateUpdated(message);
        return undefined;
      }
      return listener(message, sender, sendResponse);
    });
  };
  globalThis.__INFINITABS_SIDEBAR_TRANSPORT__ = shimTransport;
})();
"""


class ScrollFixtureHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        name = parse_qs(urlparse(self.path).query).get("row", ["initial"])[0]
        body = f"<!doctype html><title>Scroll fixture {name}</title><h1>Local scroll fixture</h1>".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class SidebarScrollCheck(ActiveTabReloadCheck):
    def url(self, index):
        return f"{self.base_url}?row={index}"

    def logical(self, index):
        return next(tab for tab in self.session()["logicalTabs"] if tab["url"] == self.url(index))

    def row(self, index):
        # Mounting refreshes ephemeral logical IDs. The generated bookmark URL remains stable through that refresh.
        return self.sidebar.locator("#tabs-container .tab-item[title=" + json.dumps(self.url(index)) + "]")

    def settle(self):
        # Smooth scrolling is browser-owned. Wait for an unchanged scroll position for 180ms rather than sleeping for an assumed animation length.
        self.sidebar.evaluate("""() => new Promise((resolve, reject) => {
            const container = document.getElementById('tabs-container');
            let previous = container.scrollTop, changed = performance.now(), started = changed;
            function frame(now) {
                if (container.scrollTop !== previous) { previous = container.scrollTop; changed = now; }
                if (now - changed >= 180) return resolve();
                if (now - started > 5000) return reject(new Error('Scroll did not settle'));
                requestAnimationFrame(frame);
            }
            requestAnimationFrame(frame);
        })""")

    def metrics(self, row):
        return row.evaluate("""element => {
            const container = document.getElementById('tabs-container');
            const bounds = container.getBoundingClientRect(), row = element.getBoundingClientRect();
            const top = bounds.top + container.clientTop, bottom = top + container.clientHeight;
            return {scrollTop: container.scrollTop, top: row.top, bottom: row.bottom,
                viewportTop: top, viewportBottom: bottom,
                fullyVisible: row.top >= top && row.bottom <= bottom,
                calls: globalThis.treeScrollCalls.slice(), outerScroll: scrollY};
        }""")

    def position(self, index, offset=180):
        self.settle()
        self.row(index).evaluate("""(element, offset) => {
            const container = document.getElementById('tabs-container');
            container.scrollTop += element.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientTop - offset;
        }""", offset)
        self.settle()
        self.sidebar.evaluate("globalThis.treeScrollCalls = []")
        return self.metrics(self.row(index))

    def wait_active(self, index):
        def active_and_saved():
            logical = self.logical(index)
            active = self.active_tab()
            return (logical if logical["logicalId"] == self.session()["lastActiveLogicalTabId"]
                    and active["id"] in logical["liveTabIds"] and active["status"] == "complete"
                    and logical["lastSavedTitle"] == logical["title"] else None)

        self.wait_until(active_and_saved, f"row {index} active and saved")
        expect(self.row(index)).to_have_class(re.compile(r"\bactive-live\b"))
        self.settle()

    def activate(self, index):
        result = self.send_message({"type": "FOCUS_OR_MOUNT_TAB", "windowId": self.window_id,
                                    "logicalId": self.logical(index)["logicalId"]})
        assert result.get("success"), result
        self.wait_active(index)

    def record(self, name, before, row, stationary=False, require_scroll=True):
        self.settle()
        after = self.metrics(row)
        record = {"name": name, "mode": self.mode, "width": self.width, "before": before, "after": after}
        self.evidence["flows"].append(record)
        # Capture before raising so a red baseline has the same geometry and visual evidence as the green run.
        if stationary or name == "locate-collapsed-group":
            self.sidebar.screenshot(path=str(self.artifacts / f"{self.mode}-{name}.png"))
        assert after["fullyVisible"], f"{name}: selected row is still clipped: {after}"
        if stationary:
            assert after["scrollTop"] == before["scrollTop"], f"{name}: visible selection moved from {before['scrollTop']} to {after['scrollTop']}"
            assert after["calls"] == [], f"{name}: fully visible row requested scrolling: {after['calls']}"
        elif require_scroll:
            assert after["calls"], f"{name}: off-screen row was not revealed"
        assert after["outerScroll"] == 0, f"{name}: scrolled the outer page"
        print(f"PASS {self.mode}/{name}", flush=True)

    def prepare_rows(self, base_url):
        self.base_url = base_url
        self.mode = "compact"
        self.prepare(base_url)
        # Reload the real sidebar page under the lane-local test shim so the bounded logical sidebar runs
        # against deterministic query responses while all mutations still flow through the real background.
        self.context.add_init_script(SIDEBAR_PROTOCOL_SHIM)
        self.sidebar.reload()
        self.sidebar.wait_for_load_state()
        self.evidence["page_console"] = []
        self.sidebar.on("console", lambda message: self.evidence["page_console"].append({"type": message.type, "text": message.text}))
        session = self.session()
        self.sidebar.evaluate("""async ({sessionId, baseUrl}) => {
            await chrome.storage.local.set({confirmDeleteLogicalTab: false});
            for (let index = 0; index < 54; index++) {
                if (index === 50) globalThis.fixtureGroup = await chrome.bookmarks.create({parentId: sessionId, title: 'Scroll fixture group [blue]'});
                await chrome.bookmarks.create({parentId: index >= 50 ? fixtureGroup.id : sessionId,
                    title: `Scroll fixture ${index}`, url: `${baseUrl}?row=${index}`});
            }
        }""", {"sessionId": session["sessionId"], "baseUrl": base_url})
        # A normal native-tab creation uses the existing canonical bookmark reload, without calling background internals or fabricating STATE_UPDATED messages.
        self.sidebar.evaluate("windowId => chrome.tabs.create({windowId, url: 'about:blank', active: false})", self.window_id)
        self.wait_until(lambda: any(tab["url"] == self.url(53) for tab in self.session()["logicalTabs"]), "generated saved rows loaded")
        # Bounded virtual rendering keeps only visible+overscan rows in the DOM, so verify the loaded total
        # through the viewport's diagnostics and a visible generated row instead of an off-screen grouped row.
        self.wait_until(lambda: int(self.sidebar.locator("#tabs-container").get_attribute("data-total-rows") or 0) >= 54,
                        "bounded virtual rows know the session size")
        expect(self.row(0)).to_be_attached()
        self.sidebar.evaluate("""() => {
            globalThis.treeScrollCalls = [];
            const original = Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView = function(options) {
                if (this.closest('#tabs-container')) treeScrollCalls.push({id: this.dataset.id, options});
                return Reflect.apply(original, this, arguments);
            };
        }""")
        self.fixture = self.sidebar  # All later native tab operations leave this observer open.

    def visible_selections(self):
        self.activate(20)
        self.activate(22)
        self.activate(20)
        before = self.position(22)
        assert before["fullyVisible"]
        self.row(22).click()
        self.wait_active(22)
        self.record("click-mounted-visible", before, self.row(22), stationary=True)

        assert not self.logical(21)["liveTabIds"]
        before = self.position(21)
        assert before["fullyVisible"]
        self.row(21).click()
        self.wait_active(21)
        self.record("click-unmounted-visible", before, self.row(21), stationary=True)

        before = self.position(21)
        self.sidebar.locator("#locate-current").click()
        self.record("locate-visible", before, self.row(21), stationary=True)

    def auto_selection(self):
        # Mount the target between the nearby native alternatives; the test observes Chrome's actual replacement rather than inventing an active-state message.
        for operation in ("unmount", "delete"):
            self.activate(22)
            before = self.position(21, offset=110)
            for index in (20, 21, 22):
                assert self.metrics(self.row(index))["fullyVisible"]
            control = ".live-indicator-wrapper" if operation == "unmount" else ".tab-delete-btn"
            self.row(22).locator(control).click()
            self.wait_until(lambda: self.sidebar.locator("#tabs-container .tab-item.active-live").count() == 1
                            and self.sidebar.locator("#tabs-container .tab-item.active-live").get_attribute("title") != self.url(22),
                            f"native replacement after {operation}")
            self.record(f"auto-select-visible-after-{operation}", before, self.sidebar.locator("#tabs-container .tab-item.active-live"), stationary=True)

        self.activate(30)
        self.activate(31)
        self.activate(30)
        self.position(0, offset=10)
        before = self.metrics(self.row(30))
        assert not before["fullyVisible"]
        self.sidebar.evaluate("globalThis.treeScrollCalls = []")
        self.send_message({"type": "UNMOUNT_LOGICAL_TAB", "windowId": self.window_id,
                           "logicalId": self.logical(30)["logicalId"]})
        self.wait_until(lambda: self.sidebar.locator("#tabs-container .tab-item.active-live").count() == 1
                        and self.sidebar.locator("#tabs-container .tab-item.active-live").get_attribute("title") != self.url(30),
                        "off-screen native replacement")
        self.record("auto-select-off-screen-after-unmount", before, self.sidebar.locator("#tabs-container .tab-item.active-live"))

    def search_selections(self):
        self.activate(20)
        self.activate(21)
        self.sidebar.locator("#search-input").fill("Scroll fixture 0")
        self.settle()
        for index, kind in ((21, "mounted"), (23, "unmounted")):
            self.activate(20)
            before = self.position(index)
            assert before["fullyVisible"]
            self.row(index).click()
            self.wait_active(index)
            self.record(f"search-click-{kind}-visible", before, self.row(index), stationary=True)

        self.activate(22)
        before = self.position(21, offset=110)
        self.row(22).locator(".live-indicator-wrapper").click()
        self.wait_until(lambda: self.sidebar.locator("#tabs-container .tab-item.active-live").count() == 1
                        and self.sidebar.locator("#tabs-container .tab-item.active-live").get_attribute("title") != self.url(22),
                        "replacement with an active search")
        self.record("search-auto-select-visible-after-unmount", before, self.sidebar.locator("#tabs-container .tab-item.active-live"), stationary=True)

        self.position(21)
        before = self.metrics(self.row(0))
        assert not before["fullyVisible"]
        self.sidebar.locator("#search-next").click()
        self.record("explicit-search-navigation", before, self.row(0))
        self.sidebar.locator("#search-input").fill("")

    def clipped_selections(self):
        for edge in ("top", "bottom", "off-screen"):
            self.activate(20)
            height = self.row(21).evaluate("element => element.getBoundingClientRect().height")
            viewport = self.sidebar.locator("#tabs-container").evaluate("element => element.clientHeight")
            offset = -height / 2 if edge == "top" else viewport - height / 2 if edge == "bottom" else viewport + 100
            before = self.position(21, offset)
            assert not before["fullyVisible"]
            self.activate(21)  # Native activation, without Playwright scrolling the clipped click target first.
            self.record(f"select-{edge}", before, self.row(21))

        before = self.position(21, offset=700)
        assert not before["fullyVisible"]
        self.sidebar.locator("#locate-current").click()
        self.record("locate-off-screen", before, self.row(21))

    def collapsed_and_hidden(self):
        self.activate(51)
        group_id = self.logical(51)["groupId"]
        self.sidebar.locator(f'.group-header[data-id="{group_id}"] .group-toggle').click()
        expect(self.row(51)).to_have_count(0)
        self.sidebar.evaluate("globalThis.treeScrollCalls = []")
        self.sidebar.locator("#locate-current").click()
        expect(self.row(51)).to_be_attached()
        # Expanding can itself place the row fully inside the viewport; an extra scroll is neither needed nor allowed in that case.
        self.record("locate-collapsed-group", {}, self.row(51), require_scroll=False)

        self.sidebar.locator("#recent-tabs-btn").click()
        expect(self.sidebar.locator("#recent-tabs-container .mru-result").first).to_be_visible()
        self.sidebar.evaluate("globalThis.treeScrollCalls = []")
        self.activate(20)
        assert self.sidebar.evaluate("treeScrollCalls") == [], "hidden normal tree requested scrolling"
        assert self.sidebar.evaluate("scrollY") == 0
        self.evidence["flows"].append({"name": "hidden-tree-stays-stationary", "mode": self.mode})
        self.sidebar.locator("#recent-tabs-btn").click()

    def popup_smoke(self):
        with self.context.expect_page() as opened:
            self.send_message({"type": "MRU_OPEN", "sourceWindowId": self.window_id})
        popup = opened.value
        popup.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error) + " | " + str(getattr(error, "stack", ""))))
        popup.on("console", lambda message: self.evidence["page_console"].append({"type": message.type, "text": message.text}))
        expect(popup.locator(".mru-result").first).to_be_visible()
        popup.set_viewport_size({"width": 420, "height": 700})
        selected = popup.locator('.mru-result[aria-selected="true"]')
        expect(selected).to_have_count(1)
        # The popup uses nearest-edge scrolling. Moving to another fully visible row must preserve its list's position.
        before = popup.locator(".mru-results").evaluate("element => element.scrollTop")
        popup.locator(".mru-search").press("ArrowDown")
        expect(selected).to_have_count(1)
        after = popup.locator(".mru-results").evaluate("element => element.scrollTop")
        assert after == before, f"Visible popup cursor jumped from {before} to {after}"
        popup.screenshot(path=str(self.artifacts / "popup-nearest-scroll.png"))
        self.evidence["flows"].append({"name": "popup-nearest-scroll", "before": before, "after": after})
        popup.close()

    def run(self, mode, width, flow="all"):
        self.mode, self.width = mode, width
        self.sidebar.set_viewport_size({"width": width, "height": 650})
        self.sidebar.evaluate("mode => chrome.storage.local.set({tabDisplayMode: mode})", mode)
        expect(self.sidebar.locator("body")).to_have_attribute("data-tab-display", mode)
        if flow == "search":
            self.search_selections()
            return
        self.visible_selections()
        self.search_selections()
        self.clipped_selections()
        self.auto_selection()
        self.collapsed_and_hidden()
        self.popup_smoke()
        assert not self.evidence["page_errors"], self.evidence["page_errors"]
        errors = [message for source in ("worker_console", "page_console") for message in self.evidence[source] if message["type"] == "error"]
        assert not errors, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--mode", choices=["all", "compact", "url", "domain"], default="all", help="Isolate a display mode for focused reruns")
    parser.add_argument("--flow", choices=["all", "search"], default="all", help="Isolate the competing passive-search scrolling regression")
    parser.add_argument("--executable-path", type=Path, help="Use an already installed Chromium when Playwright's pinned revision is absent")
    args = parser.parse_args()
    if not args.artifacts_dir.is_dir():
        parser.error("--artifacts-dir must already exist")
    artifacts = Path(tempfile.mkdtemp(prefix="sidebar-scroll-", dir=args.artifacts_dir))
    extension = Path(__file__).resolve().parents[1] / "src"
    server = ThreadingHTTPServer(("127.0.0.1", 0), ScrollFixtureHandler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print(f"Evidence/profile retained: {artifacts}", flush=True)
    try:
        with sync_playwright() as playwright:
            for mode, width in (("compact", 320), ("url", 420), ("domain", 320)):
                if args.mode not in ("all", mode):
                    continue
                mode_artifacts = artifacts / mode
                mode_artifacts.mkdir()
                profile = mode_artifacts / "profile"
                context = playwright.chromium.launch_persistent_context(str(profile), headless=args.headless,
                    channel="chromium", viewport={"width": 1100, "height": 800},
                    executable_path=str(args.executable_path) if args.executable_path else None,
                    ignore_default_args=["--disable-extensions"],
                    args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"])
                context.set_default_timeout(15000)
                check = SidebarScrollCheck(context, mode_artifacts)
                check.evidence.update(extension=str(extension), chromium=context.browser.version, isolated_profile=str(profile))
                try:
                    check.prepare_rows(f"http://127.0.0.1:{server.server_port}/fixture")
                    check.run(mode, width, args.flow)
                    print(f"PASS {mode}: {len(check.evidence['flows'])} real-extension scroll flows", flush=True)
                except Exception as error:
                    check.evidence["failure"] = str(error)
                    if hasattr(check, "sidebar") and not check.sidebar.is_closed():
                        check.sidebar.screenshot(path=str(mode_artifacts / "failure.png"))
                    raise
                finally:
                    (mode_artifacts / "evidence.json").write_text(json.dumps(check.evidence, indent=2), encoding="utf-8")
                    context.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


if __name__ == "__main__":
    main()

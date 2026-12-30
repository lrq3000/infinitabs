"""Real Chromium proof for the sidebar refresh contract (Stage 1 + Stage 2).

Drives the real unpacked extension in disposable profiles:
- Live Only row deletion of every tab in a group, and header cross-button deletion (hydrated and unhydrated).
- Saved-only preservation and normal-mode auto-delete of an emptied flat group, plus normal collapse/expand and cross-button controls.
- Dropped-delta action-reply sync check, bounded reconcile, and worker restart epoch change.
- Large bulk deletion publishing one O(1) invalidation followed by bounded visible reconcile.
- Request/DOM bounds: bounded rendered rows, no GET_CURRENT_SESSION_STATE, no GET_LOGICAL_ITEMS N-snapshot, zero bookmark getSubTree calls.

Run: python -B test/verify_sidebar_refresh.py --headless --artifacts-dir <existing-temp-dir>
"""

import argparse
import hashlib
import json
import time
import traceback
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

from browser_finder import find_chromium_executable
from verify_active_tab_reload import ChromiumProfile, FixtureHandler

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EXTENSION_DIR = REPO_ROOT / "src"
FLOWS = [
    "live_only_row_delete_and_cross",
    "live_only_unhydrated_group_cross",
    "saved_only_and_normal_controls",
    "dropped_delta_and_worker_restart",
    "bulk_invalidation_bounds",
]
DOM_ROW_BOUND = 120
FORBIDDEN_REQUESTS = {"GET_CURRENT_SESSION_STATE"}


class SidebarRefreshCheck:
    """Drives one isolated real-extension profile with bounded condition waits."""

    def __init__(self, context, artifacts, flow):
        self.context = context
        self.artifacts = Path(artifacts)
        self.flow = flow
        self.evidence = {
            "flow": flow,
            "page_errors": [],
            "page_console": [],
            "worker_console": [],
            "dialogs": [],
            "steps": [],
        }
        self.context.on("serviceworker", self.observe_worker)
        for worker in self.context.service_workers:
            self.observe_worker(worker)

    def observe_worker(self, worker):
        worker.on("console", lambda msg: self.evidence["worker_console"].append(
            {"type": msg.type, "text": msg.text}
        ))

    def wait_until(self, predicate, description, timeout=25.0):
        deadline = time.monotonic() + timeout
        last_error = None
        while time.monotonic() < deadline:
            try:
                result = predicate()
                if result:
                    return result
            except Exception as error:
                last_error = error
            self.fixture.wait_for_timeout(75)
        raise AssertionError(f"Timed out waiting for {description}: {last_error or 'predicate stayed false'}")

    def record(self, name, **details):
        entry = {"name": name, **details}
        self.evidence["steps"].append(entry)
        return entry

    def install_logging(self):
        self.sidebar.evaluate(
            """() => {
                if (window.__refreshWrapped) return;
                window.__refreshWrapped = true;
                window.__refreshLog = { outgoing: [], incoming: [], getSubTreeCalls: 0 };
                const originalSend = chrome.runtime.sendMessage.bind(chrome.runtime);
                chrome.runtime.sendMessage = async (...args) => {
                    const message = args[0];
                    const entry = {
                        at: Date.now(),
                        type: message?.type ?? null,
                        windowId: message?.windowId ?? null,
                        sessionId: message?.sessionId ?? null,
                        containerId: message?.containerId ?? null,
                        limit: message?.limit ?? null,
                        anchorLogicalId: message?.anchorLogicalId ?? null
                    };
                    try {
                        const response = await originalSend(...args);
                        try { entry.response = structuredClone(response); } catch { entry.response = null; }
                        window.__refreshLog.outgoing.push(entry);
                        return response;
                    } catch (error) {
                        entry.error = String(error);
                        window.__refreshLog.outgoing.push(entry);
                        throw error;
                    }
                };
                chrome.runtime.onMessage.addListener(message => {
                    if (!message || typeof message !== 'object') return;
                    let payloadBytes = null;
                    try { payloadBytes = JSON.stringify(message).length; } catch {}
                    window.__refreshLog.incoming.push({
                        at: Date.now(),
                        type: message.type ?? null,
                        windowId: message.windowId ?? null,
                        sessionId: message.sessionId ?? null,
                        invalidation: message.invalidation === true,
                        sessionDeleted: message.sessionDeleted === true,
                        workerEpoch: message.workerEpoch ?? null,
                        sessionSeq: message.sessionSeq ?? null,
                        upserts: Array.isArray(message.upserts) ? message.upserts.length : null,
                        moved: Array.isArray(message.moved) ? message.moved.length : null,
                        deleted: Array.isArray(message.deleted) ? message.deleted.length : null,
                        liveChanges: Array.isArray(message.liveChanges) ? message.liveChanges.length : null,
                        payloadBytes
                    });
                });
                if (chrome.bookmarks?.getSubTree) {
                    const original = chrome.bookmarks.getSubTree.bind(chrome.bookmarks);
                    chrome.bookmarks.getSubTree = (...args) => {
                        window.__refreshLog.getSubTreeCalls += 1;
                        return original(...args);
                    };
                }
            }"""
        )

    def install_worker_bookmark_counter(self):
        try:
            self.worker.evaluate(
                """() => {
                    globalThis.__refreshWorker = globalThis.__refreshWorker || { dropped: 0, getSubTreeCalls: 0 };
                    if (globalThis.__refreshWorkerBookmarkHook) return;
                    globalThis.__refreshWorkerBookmarkHook = true;
                    if (chrome.bookmarks?.getSubTree) {
                        const original = chrome.bookmarks.getSubTree.bind(chrome.bookmarks);
                        chrome.bookmarks.getSubTree = (...args) => {
                            globalThis.__refreshWorker.getSubTreeCalls += 1;
                            return original(...args);
                        };
                    }
                }"""
            )
        except Exception:
            pass

    def reset_logs(self):
        self.sidebar.evaluate(
            """() => {
                if (!window.__refreshLog) return;
                window.__refreshLog.outgoing = [];
                window.__refreshLog.incoming = [];
            }"""
        )

    def sidebar_logs(self):
        return self.sidebar.evaluate("() => window.__refreshLog ?? { outgoing: [], incoming: [], getSubTreeCalls: 0 }")

    def worker_stats(self):
        try:
            return self.worker.evaluate("() => globalThis.__refreshWorker ?? { dropped: 0, getSubTreeCalls: 0 }")
        except Exception:
            return {"dropped": 0, "getSubTreeCalls": 0}

    def prepare(self):
        self.worker = self.context.service_workers[0] if self.context.service_workers else self.context.wait_for_event("serviceworker")
        extension_id = urlparse(self.worker.url).netloc
        self.evidence["extension_id"] = extension_id
        self.fixture = self.context.pages[0]
        self.fixture.goto(self.fixture_url)
        cdp = self.context.new_cdp_session(self.fixture)
        try:
            with self.context.expect_page() as opened:
                cdp.send("Target.createTarget", {
                    "url": f"chrome-extension://{extension_id}/sidebar.html",
                    "background": True
                })
        finally:
            cdp.detach()
        self.sidebar = opened.value
        self.sidebar.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error)))
        self.sidebar.on("console", lambda msg: self.evidence["page_console"].append(
            {"type": msg.type, "text": msg.text}
        ))
        self.sidebar.on("dialog", self.accept_dialog)
        self.sidebar.wait_for_load_state()
        self.sidebar.set_viewport_size({"width": 360, "height": 900})
        self.sidebar.wait_for_selector("#tabs-container .tab-item")
        target = self.worker.evaluate("async () => (await chrome.tabs.query({active: true}))[0]")
        self.window_id = target["windowId"]
        self.active_tab_id = target["id"]
        self.wait_until(lambda: self.sidebar.locator("#session-selector").input_value() != "", "session selector")
        self.install_logging()
        self.install_worker_bookmark_counter()

    def accept_dialog(self, dialog):
        self.evidence["dialogs"].append({"type": dialog.type, "message": dialog.message})
        dialog.accept()

    def reload_sidebar(self):
        self.sidebar.reload()
        self.sidebar.wait_for_load_state()
        self.sidebar.wait_for_selector("#tabs-container .tab-item")
        self.wait_until(lambda: self.sidebar.locator("#session-selector").input_value() != "", "reloaded session selector")
        self.install_logging()

    def snapshot(self):
        return self.sidebar.evaluate(
            """() => {
                const container = document.getElementById('tabs-container');
                const bounds = container?.getBoundingClientRect();
                const toSnapshot = element => {
                    const rect = element.getBoundingClientRect();
                    return {
                        id: element.dataset.id ?? null,
                        title: element.querySelector?.('.group-title-text, .tab-title')?.textContent ?? '',
                        collapsed: element.classList.contains('collapsed'),
                        live: element.classList.contains('live'),
                        indented: element.classList.contains('indented'),
                        visible: Boolean(bounds && rect.bottom > bounds.top && rect.top < bounds.bottom),
                        top: rect.top,
                        bottom: rect.bottom
                    };
                };
                const headers = [...document.querySelectorAll('#tabs-container .group-header')].map(toSnapshot);
                const tabs = [...document.querySelectorAll('#tabs-container .tab-item')].map(toSnapshot);
                return {
                    headers,
                    tabs,
                    rowCount: headers.length + tabs.length,
                    childRowCount: tabs.filter(tab => tab.indented).length,
                    liveOnlyActive: document.getElementById('show-live-only-btn')?.classList.contains('active') ?? false,
                    totalRows: container?.dataset.totalRows ?? null,
                    renderedRows: container?.dataset.renderedRows ?? null,
                    scrollTop: container?.scrollTop ?? 0
                };
            }"""
        )

    def dump_db(self):
        return self.sidebar.evaluate(
            """async () => {
                const db = await new Promise((resolve, reject) => {
                    const request = indexedDB.open('infinitabs-core');
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                const readAll = store => new Promise((resolve, reject) => {
                    if (!db.objectStoreNames.contains(store)) { resolve([]); return; }
                    const tx = db.transaction(store, 'readonly');
                    const request = tx.objectStore(store).getAll();
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                const [sessions, nodes, liveLinks, nativeGroupLinks] = await Promise.all([
                    readAll('sessions'), readAll('nodes'), readAll('liveLinks'), readAll('nativeGroupLinks')
                ]);
                db.close();
                return { sessions, nodes, liveLinks, nativeGroupLinks };
            }"""
        )

    def db_summary(self):
        db = self.dump_db()
        return {
            "sessions": len(db["sessions"]),
            "nodes": len(db["nodes"]),
            "liveLinks": len(db["liveLinks"]),
            "nativeGroupLinks": len(db["nativeGroupLinks"]),
            "groups": [
                {key: node.get(key) for key in ("logicalId", "name", "childCount", "logicalTabCount", "containerId")}
                for node in db["nodes"] if node.get("kind") == "group"
            ]
        }

    def find_group(self, title):
        db = self.dump_db()
        group = next((node for node in db["nodes"] if node.get("kind") == "group" and node.get("name") == title), None)
        if not group:
            return None
        children = [node for node in db["nodes"] if node.get("containerId") == group["logicalId"]]
        return {"group": group, "children": children, "liveLinks": db["liveLinks"]}

    def wait_group_gone(self, title):
        self.wait_until(lambda: self.find_group(title) is None, f"committed deletion of group {title}")

    def wait_group(self, title):
        return self.wait_until(lambda: self.find_group(title), f"committed group {title}")

    def header_locator(self, title):
        return self.sidebar.locator(
            f"#tabs-container .group-header:has(.group-title-text:text-is({json.dumps(title)}))"
        )

    def header_present(self, title):
        return self.sidebar.locator(
            f"#tabs-container .group-header .group-title-text:text-is({json.dumps(title)})"
        ).count() > 0

    def wait_header_present(self, title, timeout=25.0):
        self.wait_until(lambda: self.header_present(title), f"group header {title}", timeout)

    def wait_header_gone(self, title, timeout=25.0):
        self.wait_until(lambda: not self.header_present(title), f"group header {title} gone", timeout)

    def click_live_only(self):
        self.sidebar.locator("#show-live-only-btn").click()
        self.wait_until(
            lambda: self.sidebar.evaluate("document.getElementById('show-live-only-btn')?.classList.contains('active')"),
            "Live Only active",
        )

    def create_background_group(self, title, count=2, color="blue", tag="group"):
        existing_headers = self.sidebar.locator("#tabs-container .group-header").count()
        tab_ids = self.worker.evaluate(
            """async ({windowId, url, count, tag}) => {
                const tabs = [];
                for (let index = 0; index < count; index += 1) {
                    tabs.push(await chrome.tabs.create({
                        windowId,
                        url: `${url}?${tag}=${index}`,
                        active: false
                    }));
                }
                return tabs.map(tab => tab.id);
            }""",
            {"windowId": self.window_id, "url": self.fixture_url, "count": count, "tag": tag},
        )
        group_id = self.worker.evaluate("ids => chrome.tabs.group({tabIds: ids})", tab_ids)
        self.wait_until(
            lambda: self.sidebar.locator("#tabs-container .group-header").count() >= existing_headers + 1,
            f"new group header for {title}",
        )
        title_selector = f"#tabs-container .group-header .group-title-text:text-is({json.dumps(title)})"
        rename_deadline = time.monotonic() + 12.0
        while time.monotonic() < rename_deadline:
            self.worker.evaluate(
                "({id, title, color}) => chrome.tabGroups.update(id, {title, color})",
                {"id": group_id, "title": title, "color": color},
            )
            self.fixture.wait_for_timeout(120)
            if self.sidebar.locator(title_selector).count() >= 1:
                break
        self.wait_header_present(title)
        return {"group_id": group_id, "tab_ids": tab_ids}

    def wait_reply(self, action_type):
        self.wait_until(
            lambda: any(entry.get("type") == action_type for entry in self.sidebar_logs().get("outgoing", [])),
            f"reply for {action_type}",
        )

    def delete_child_rows(self, title):
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if not self.header_present(title):
                break
            snap = self.snapshot()
            children = [tab for tab in snap["tabs"] if tab["indented"] and tab["visible"]]
            if not children:
                break
            replies_before = sum(
                1 for entry in self.sidebar_logs().get("outgoing", [])
                if entry.get("type") == "DELETE_LOGICAL_TAB"
            )
            row = self.sidebar.locator(f'#tabs-container .tab-item[data-id="{children[0]["id"]}"]')
            row.hover()
            row.locator(".tab-delete-btn").click()
            self.wait_until(
                lambda: sum(
                    1 for entry in self.sidebar_logs().get("outgoing", [])
                    if entry.get("type") == "DELETE_LOGICAL_TAB"
                ) > replies_before,
                "DELETE_LOGICAL_TAB reply",
            )
            self.fixture.wait_for_timeout(150)
        else:
            raise AssertionError(f"row delete loop did not finish for {title}")

    def click_group_cross(self, title, expected_action):
        self.reset_logs()
        self.header_locator(title).hover()
        self.header_locator(title).locator(".group-delete-btn").click()
        self.wait_reply(expected_action)

    def stop_worker(self):
        cdp = self.context.new_cdp_session(self.fixture)
        versions = {}
        cdp.on("ServiceWorker.workerVersionUpdated", lambda event: versions.update(
            {version["versionId"]: version for version in event["versions"]}
        ))
        try:
            cdp.send("ServiceWorker.enable")
            version = self.wait_until(
                lambda: next(
                    (value for value in versions.values()
                     if value["scriptURL"] == self.worker.url and value["runningStatus"] == "running"),
                    None,
                ),
                "running extension service worker",
            )
            cdp.send("ServiceWorker.stopWorker", {"versionId": version["versionId"]})
            self.wait_until(lambda: versions[version["versionId"]]["runningStatus"] == "stopped", "worker stopped")
        finally:
            cdp.detach()

    def wait_for_responsive_worker(self):
        def probe():
            for worker in list(self.context.service_workers):
                try:
                    if worker.evaluate("() => true"):
                        return worker
                except Exception:
                    continue
            return None
        return self.wait_until(probe, "responsive restarted worker", timeout=30.0)

    def request_types(self):
        return [entry.get("type") for entry in self.sidebar_logs().get("outgoing", [])]

    def assert_bounded_requests_and_dom(self):
        logs = self.sidebar_logs()
        outgoing = logs.get("outgoing", [])
        types = [entry.get("type") for entry in outgoing]
        assert not (set(types) & FORBIDDEN_REQUESTS), types
        page_requests = [entry for entry in outgoing if entry.get("type") == "GET_CONTAINER_PAGE"]
        assert all(isinstance(entry.get("limit"), int) and entry["limit"] <= 200 for entry in page_requests), page_requests
        snap = self.snapshot()
        assert snap["rowCount"] <= DOM_ROW_BOUND, snap["rowCount"]
        if logs.get("getSubTreeCalls", 0) > 0:
            raise AssertionError(f"bookmark getSubTree called {logs['getSubTreeCalls']} times")
        worker_stats = self.worker_stats()
        if worker_stats.get("getSubTreeCalls", 0) > 0:
            raise AssertionError(f"worker bookmark getSubTree called {worker_stats['getSubTreeCalls']} times")

    def run_live_only_row_delete_and_cross(self):
        self.click_live_only()
        self.create_background_group("Live Row Group", count=2, color="blue", tag="liverow")
        self.wait_header_present("Live Row Group")
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 2, "two live group rows")
        self.reset_logs()
        self.delete_child_rows("Live Row Group")
        self.wait_group_gone("Live Row Group")
        self.wait_header_gone("Live Row Group")
        snap_after_rows = self.snapshot()
        assert snap_after_rows["liveOnlyActive"] is True
        self.record("live_rows_deleted", snapshot=snap_after_rows, db=self.db_summary(), outgoing=self.request_types())
        self.sidebar.screenshot(path=str(self.artifacts / "live-only-rows-after.png"))

        self.create_background_group("Live Cross Group", count=2, color="red", tag="livecross")
        self.wait_header_present("Live Cross Group")
        self.click_group_cross("Live Cross Group", "DELETE_MOUNTED_TABS_IN_GROUP")
        self.wait_group_gone("Live Cross Group")
        self.wait_header_gone("Live Cross Group")
        self.assert_bounded_requests_and_dom()
        self.record("live_cross_deleted", snapshot=self.snapshot(), db=self.db_summary())

    def run_live_only_unhydrated_group_cross(self):
        titles = [f"PreGroup {index}" for index in range(6)]
        for index, title in enumerate(titles):
            self.create_background_group(title, count=2, color="blue", tag=f"pre{index}")
        # Expose the real SidebarSessionView through the guarded transport seam so the test can prove the
        # target group's child container was not hydrated before its cross-button click.
        self.sidebar.add_init_script(
            "globalThis.__INFINITABS_SIDEBAR_TRANSPORT__ = message => chrome.runtime.sendMessage(message);"
        )
        self.reload_sidebar()
        self.click_live_only()
        self.wait_until(
            lambda: sum(1 for h in self.snapshot()["headers"] if h["title"] in titles) >= len(titles),
            "all pre-existing group headers visible in Live Only",
        )
        self.wait_until(
            lambda: self.sidebar.evaluate("() => Boolean(globalThis.__sidebarTestView)"),
            "sidebar view diagnostic exposed",
        )
        self.reset_logs()
        target_title = titles[-1]
        group_before = self.wait_group(target_title)
        target_group_id = group_before["group"]["logicalId"]
        target_container_loaded = self.sidebar.evaluate(
            "groupId => Boolean(globalThis.__sidebarTestView?.containers?.has(groupId))",
            target_group_id,
        )
        assert target_container_loaded is False, f"target group child container must be unloaded before click: {target_group_id}"
        self.click_group_cross(target_title, "DELETE_MOUNTED_TABS_IN_GROUP")
        self.wait_group_gone(target_title)
        self.wait_header_gone(target_title)
        self.assert_bounded_requests_and_dom()
        self.record(
            "unhydrated_cross_deleted",
            target_title=target_title,
            target_logical_id=target_group_id,
            target_container_unloaded_before_click=True,
            snapshot=self.snapshot(),
            outgoing=self.request_types(),
            db=self.db_summary(),
        )
        self.sidebar.screenshot(path=str(self.artifacts / "live-only-unhydrated-after.png"))

    def run_saved_only_and_normal_controls(self):
        self.create_background_group("Controls Group", count=2, color="blue", tag="controls")
        self.wait_header_present("Controls Group")
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 2, "controls group children")
        self.header_locator("Controls Group").locator(".group-toggle").click()
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 0, "controls group collapsed")
        self.header_locator("Controls Group").locator(".group-toggle").click()
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 2, "controls group expanded")
        self.record("normal_collapse_expand", snapshot=self.snapshot())

        # Unmount one child so it becomes saved-only while its mounted sibling remains.
        row = self.sidebar.locator("#tabs-container .tab-item.indented.live").first
        logical_id = row.get_attribute("data-id")
        row.hover()
        row.locator(".live-indicator-wrapper").click()
        self.wait_until(
            lambda: self.sidebar.locator(f'#tabs-container .tab-item[data-id="{logical_id}"]').get_attribute("class").find(" live") == -1,
            "saved-only row lost live indicator",
        )
        self.wait_until(
            lambda: all(link.get("logicalId") != logical_id for link in self.dump_db()["liveLinks"]),
            "saved-only live link detached",
        )
        state = self.wait_group("Controls Group")
        assert state["group"]["childCount"] == 2
        assert len(state["children"]) == 2
        # Delete the remaining mounted child: saved-only child keeps the group alive.
        row2 = self.sidebar.locator("#tabs-container .tab-item.indented.live").first
        row2.hover()
        row2.locator(".tab-delete-btn").click()
        self.wait_until(
            lambda: (lambda group: group is not None and group["group"]["childCount"] == 1)(self.find_group("Controls Group")),
            "group childCount 1 after mounted sibling deletion",
        )
        self.wait_header_present("Controls Group")
        saved_state = self.find_group("Controls Group")
        assert len(saved_state["children"]) == 1
        assert saved_state["children"][0]["title"]
        saved_id = saved_state["children"][0]["logicalId"]
        self.wait_until(
            lambda: self.sidebar.locator(f'#tabs-container .tab-item[data-id="{saved_id}"]').count() == 1,
            "saved-only child row still visible in normal mode",
        )
        self.record("saved_only_preserved", group=saved_state["group"], child=saved_state["children"][0])
        # Delete the saved-only child: now the emptied flat group auto-deletes.
        saved_row = self.sidebar.locator(f'#tabs-container .tab-item[data-id="{saved_id}"]')
        saved_row.hover()
        saved_row.locator(".tab-delete-btn").click()
        self.wait_group_gone("Controls Group")
        self.wait_header_gone("Controls Group")
        self.record("normal_auto_delete_last_tab", snapshot=self.snapshot(), db=self.db_summary())

        # Normal-mode group cross button still removes the group and all contents.
        self.create_background_group("Normal Cross Group", count=2, color="green", tag="normalcross")
        self.wait_header_present("Normal Cross Group")
        self.click_group_cross("Normal Cross Group", "DELETE_LOGICAL_GROUP")
        self.wait_group_gone("Normal Cross Group")
        self.wait_header_gone("Normal Cross Group")
        self.assert_bounded_requests_and_dom()
        self.record("normal_cross_deleted", snapshot=self.snapshot(), db=self.db_summary())
        self.sidebar.screenshot(path=str(self.artifacts / "normal-after.png"))

    def install_drop_hook(self):
        self.worker.evaluate(
            """windowId => {
                globalThis.__refreshWorker = globalThis.__refreshWorker || { dropped: 0, getSubTreeCalls: 0 };
                if (!globalThis.__refreshDropHook) {
                    globalThis.__refreshDropHook = true;
                    const originalSend = chrome.runtime.sendMessage.bind(chrome.runtime);
                    chrome.runtime.sendMessage = (...args) => {
                        const message = args[0];
                        if (globalThis.__refreshWorker.dropWindowId === windowId
                            && message?.type === 'LOGICAL_NODES_CHANGED') {
                            globalThis.__refreshWorker.dropped += 1;
                            globalThis.__refreshWorker.lastDropped = {
                                workerEpoch: message.workerEpoch ?? null,
                                sessionSeq: message.sessionSeq ?? null,
                                actionSeq: message.actionSeq ?? null
                            };
                            return Promise.resolve();
                        }
                        return originalSend(...args);
                    };
                }
                globalThis.__refreshWorker.dropped = 0;
                globalThis.__refreshWorker.dropWindowId = windowId;
            }""",
            self.window_id,
        )

    def disable_drop_hook(self):
        try:
            self.worker.evaluate("() => { if (globalThis.__refreshWorker) globalThis.__refreshWorker.dropWindowId = null; }")
        except Exception:
            pass

    def sidebar_token(self):
        return self.sidebar.evaluate(
            "async windowId => await chrome.runtime.sendMessage({ type: 'GET_SESSION_SYNC', windowId })",
            self.window_id,
        )

    def click_add_tab_and_wait_node(self):
        before = len(self.dump_db()["nodes"])
        self.sidebar.locator("#add-new-tab-btn").click()
        self.wait_until(lambda: len(self.dump_db()["nodes"]) == before + 1, "new logical node committed", timeout=30.0)
        db = self.dump_db()
        return next(node for node in db["nodes"] if node.get("url") in ("chrome://newtab/", "chrome://newtab") or node.get("title"))

    def new_node_after_add(self, before_ids):
        def find():
            db = self.dump_db()
            return next((node for node in db["nodes"] if node["logicalId"] not in before_ids), None)
        return self.wait_until(find, "new logical node committed", timeout=30.0)

    def run_dropped_delta_and_worker_restart(self):
        # 1) Drop the worker's LOGICAL_NODES_CHANGED deltas for one sidebar action; the action reply sync check must reconcile.
        self.reset_logs()
        before_ids = {node["logicalId"] for node in self.dump_db()["nodes"]}
        self.install_drop_hook()
        self.sidebar.locator("#add-new-tab-btn").click()
        new_node = self.new_node_after_add(before_ids)
        self.wait_until(
            lambda: self.sidebar.locator(f'#tabs-container .tab-item[data-id="{new_node["logicalId"]}"]').count() == 1,
            "reconciled sidebar shows new tab after dropped delta",
            timeout=30.0,
        )
        self.disable_drop_hook()
        worker_stats = self.worker_stats()
        assert worker_stats.get("dropped", 0) >= 1, worker_stats
        outgoing = self.sidebar_logs().get("outgoing", [])
        types = [entry.get("type") for entry in outgoing]
        assert "GET_SESSION_SYNC" in types, types
        assert "GET_SESSION_META" in types, types
        assert "GET_CONTAINER_PAGE" in types, types
        assert not (set(types) & FORBIDDEN_REQUESTS), types
        assert "GET_LOGICAL_ITEMS" not in types, types
        page_requests = [entry for entry in outgoing if entry.get("type") == "GET_CONTAINER_PAGE"]
        assert len(page_requests) <= 2, page_requests
        self.assert_bounded_requests_and_dom()
        self.record(
            "dropped_delta_reconciled",
            dropped=worker_stats,
            new_logical_id=new_node["logicalId"],
            request_types=types,
            snapshot=self.snapshot(),
        )
        self.sidebar.screenshot(path=str(self.artifacts / "dropped-delta-reconciled.png"))

        # 2) Worker restart changes workerEpoch; an action reply/focus check reconciles through bounded reads.
        token_before = self.sidebar_token()
        assert token_before and token_before.get("workerEpoch"), token_before
        self.reset_logs()
        before_restart_ids = {node["logicalId"] for node in self.dump_db()["nodes"]}
        self.stop_worker()
        self.sidebar.locator("#add-new-tab-btn").click()
        restarted_node = self.new_node_after_add(before_restart_ids)
        self.worker = self.wait_for_responsive_worker()
        self.install_worker_bookmark_counter()
        self.wait_until(
            lambda: self.sidebar.locator(f'#tabs-container .tab-item[data-id="{restarted_node["logicalId"]}"]').count() == 1,
            "sidebar shows new tab after worker restart reconcile",
            timeout=30.0,
        )
        self.wait_until(
            lambda: any(entry.get("type") == "GET_CONTAINER_PAGE" for entry in self.sidebar_logs().get("outgoing", [])),
            "bounded root page requested after worker restart",
            timeout=30.0,
        )
        self.assert_bounded_requests_and_dom()
        token_after = self.sidebar_token()
        assert token_after and token_after.get("workerEpoch") != token_before.get("workerEpoch"), {
            "before": token_before,
            "after": token_after,
        }
        self.record(
            "worker_restart_reconciled",
            token_before=token_before,
            token_after=token_after,
            new_logical_id=restarted_node["logicalId"],
            request_types=self.request_types(),
            snapshot=self.snapshot(),
        )
        self.sidebar.screenshot(path=str(self.artifacts / "worker-restart-reconciled.png"))

    def run_bulk_invalidation_bounds(self):
        # A 66-tab group deletion exceeds the 64-record bulk threshold: one O(1) invalidation + bounded visible reconcile.
        group_info = self.create_background_group("Bulk Group", count=66, color="purple", tag="bulk")
        self.wait_header_present("Bulk Group")
        self.wait_until(lambda: self.snapshot()["rowCount"] <= DOM_ROW_BOUND, "DOM rows bounded before bulk delete")

        def bulk_group_settled():
            db = self.dump_db()
            group = next((node for node in db["nodes"] if node.get("kind") == "group" and node.get("name") == "Bulk Group"), None)
            if not group:
                return False
            children = [node for node in db["nodes"] if node.get("containerId") == group["logicalId"]]
            if len(children) != 66:
                return False
            links = [link for link in db["nativeGroupLinks"] if link.get("logicalGroupId") == group["logicalId"]]
            if not links:
                return False
            native_group_id = links[0].get("nativeGroupId")
            child_ids = {child["logicalId"] for child in children}
            return all(
                link.get("nativeGroupId") == native_group_id
                for link in db["liveLinks"] if link.get("logicalId") in child_ids
            )

        self.wait_until(bulk_group_settled, "all 66 bulk tabs committed into the native/logical group", timeout=30.0)
        bulk_state = self.find_group("Bulk Group")
        self.record(
            "bulk_group_before_delete",
            group_count=len(bulk_state["children"]) if bulk_state else None,
            persisted_child_count=bulk_state["group"].get("childCount") if bulk_state else None,
            native_group_id=group_info["group_id"],
            db_summary=self.db_summary(),
        )
        self.reset_logs()
        self.click_group_cross("Bulk Group", "DELETE_LOGICAL_GROUP")
        self.wait_group_gone("Bulk Group")
        self.wait_header_gone("Bulk Group")
        self.wait_until(
            lambda: any(entry.get("type") == "LOGICAL_NODES_CHANGED" and entry.get("invalidation") is True
                        for entry in self.sidebar_logs().get("incoming", [])),
            "bulk invalidation delivered to sidebar",
            timeout=30.0,
        )
        self.wait_until(
            lambda: any(entry.get("type") == "GET_CONTAINER_PAGE"
                        for entry in self.sidebar_logs().get("outgoing", [])),
            "visible sidebar reconciled root page after bulk invalidation",
            timeout=30.0,
        )
        self.fixture.wait_for_timeout(250)
        logs = self.sidebar_logs()
        invalidations = [
            entry for entry in logs["incoming"]
            if entry.get("type") == "LOGICAL_NODES_CHANGED" and entry.get("invalidation") is True
        ]
        assert len(invalidations) == 1, invalidations
        invalidation = invalidations[0]
        assert invalidation["upserts"] == 0 and invalidation["deleted"] == 0 and invalidation["moved"] == 0, invalidation
        assert invalidation.get("payloadBytes", 0) < 2000, invalidation
        assert invalidation.get("workerEpoch") and isinstance(invalidation.get("sessionSeq"), int), invalidation
        outgoing = logs["outgoing"]
        meta_requests = [entry for entry in outgoing if entry.get("type") == "GET_SESSION_META"]
        page_requests = [entry for entry in outgoing if entry.get("type") == "GET_CONTAINER_PAGE"]
        sync_requests = [entry for entry in outgoing if entry.get("type") == "GET_SESSION_SYNC"]
        assert len(meta_requests) == 1, meta_requests
        assert len(page_requests) == 1, page_requests
        assert len(sync_requests) <= 1, sync_requests
        self.assert_bounded_requests_and_dom()
        self.record(
            "bulk_invalidation_reconciled",
            invalidation=invalidation,
            invalidation_count=len(invalidations),
            reconcile_meta_requests=len(meta_requests),
            reconcile_page_requests=len(page_requests),
            sync_check_requests=len(sync_requests),
            outgoing=self.request_types(),
            snapshot=self.snapshot(),
            db=self.db_summary(),
        )
        self.sidebar.screenshot(path=str(self.artifacts / "bulk-invalidation-after.png"))

    def run(self):
        getattr(self, f"run_{self.flow}")()
        assert self.evidence["page_errors"] == [], self.evidence["page_errors"]
        console_errors = [
            entry for source in ("worker_console", "page_console")
            for entry in self.evidence[source] if entry["type"] == "error"
        ]
        assert console_errors == [], console_errors
        self.evidence["final_snapshot"] = self.snapshot()
        self.evidence["final_db_summary"] = self.db_summary()


def source_hashes(extension_dir):
    return {
        str(path.relative_to(extension_dir)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(extension_dir.rglob("*")) if path.is_file()
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--flow", choices=["all", *FLOWS], default="all")
    parser.add_argument("--extension-dir", type=Path, default=DEFAULT_EXTENSION_DIR)
    parser.add_argument("--executable-path", type=Path, default=None)
    args = parser.parse_args()
    args.artifacts_dir.mkdir(parents=True, exist_ok=True)
    extension_dir = args.extension_dir.resolve()
    if not extension_dir.is_dir():
        parser.error("--extension-dir must be a directory")
    executable = str(args.executable_path) if args.executable_path else find_chromium_executable()
    artifacts = Path(args.artifacts_dir)
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    Thread(target=server.serve_forever, daemon=True).start()
    fixture_url = f"http://127.0.0.1:{server.server_port}/fixture"
    summary = {"flows": {}, "failures": []}
    try:
        with sync_playwright() as playwright:
            for flow in (FLOWS if args.flow == "all" else [args.flow]):
                folder = artifacts / flow
                folder.mkdir(exist_ok=True)
                flow_evidence = {"flow": flow}
                try:
                    with ChromiumProfile(prefix="rf-", dir=str(artifacts)) as profile:
                        context = playwright.chromium.launch_persistent_context(
                            profile,
                            headless=args.headless,
                            channel="chromium",
                            viewport={"width": 1100, "height": 950},
                            executable_path=executable,
                            ignore_default_args=["--disable-extensions"],
                            args=[
                                f"--disable-extensions-except={extension_dir}",
                                f"--load-extension={extension_dir}",
                            ],
                        )
                        context.set_default_timeout(30000)
                        check = SidebarRefreshCheck(context, folder, flow)
                        check.fixture_url = fixture_url
                        try:
                            check.prepare()
                            check.run()
                            flow_evidence = {
                                **check.evidence,
                                "status": "pass",
                                "chromium": context.browser.version,
                                "isolated_profile": profile,
                                "extension": str(extension_dir),
                                "source_sha256": source_hashes(extension_dir),
                                "test_sha256": {
                                    "verify_sidebar_refresh.py": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
                                },
                            }
                            print(f"PASS {flow}", flush=True)
                        except Exception as error:
                            flow_evidence = {
                                **check.evidence,
                                "status": "fail",
                                "failure": str(error),
                                "traceback": traceback.format_exc(),
                                "chromium": context.browser.version if context.browser else None,
                                "isolated_profile": profile,
                                "extension": str(extension_dir),
                            }
                            summary["failures"].append(f"{flow}: {error}")
                            sidebar = getattr(check, "sidebar", None)
                            if sidebar is not None and not sidebar.is_closed():
                                sidebar.screenshot(path=str(folder / "failure.png"))
                            print(f"FAIL {flow}: {error}", flush=True)
                        finally:
                            context.close()
                finally:
                    (folder / "evidence.json").write_text(json.dumps(flow_evidence, indent=2), encoding="utf-8")
                    summary["flows"][flow] = flow_evidence.get("status", "fail")
    finally:
        server.shutdown()
        server.server_close()
    (artifacts / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    assert not summary["failures"], summary["failures"]


if __name__ == "__main__":
    main()

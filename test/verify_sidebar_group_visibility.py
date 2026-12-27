"""Real Chromium proof for sidebar group visibility in normal and Live Only modes.

The verifier loads the unpacked extension in a disposable persistent profile, drives the real
sidebar page against the real background worker, and exercises groups created through Chrome's
own tabs/tabGroups APIs. It covers normal collapse/expand, Live Only collapse/expand, groups that
pre-date a Live Only toggle, a new background-only group, and persistence after a sidebar reload.

Run: python -B test/verify_sidebar_group_visibility.py --artifacts-dir <existing-temp-dir>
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
    "normal_collapse_expand",
    "live_only_collapse_expand",
    "live_only_existing_groups",
    "live_only_new_background_group",
]


class GroupVisibilityCheck:
    """Drives one isolated real-extension profile with bounded condition waits."""

    def __init__(self, context, artifacts, flow):
        self.context = context
        self.artifacts = artifacts
        self.flow = flow
        self.evidence = {
            "flow": flow,
            "page_errors": [],
            "page_console": [],
            "worker_console": [],
            "steps": [],
        }
        self.context.on("serviceworker", self.observe_worker)
        for worker in self.context.service_workers:
            self.observe_worker(worker)

    def observe_worker(self, worker):
        worker.on("console", lambda msg: self.evidence["worker_console"].append(
            {"type": msg.type, "text": msg.text}
        ))

    def wait_until(self, predicate, description, timeout=15.0):
        deadline = time.monotonic() + timeout
        last_error = None
        while time.monotonic() < deadline:
            try:
                result = predicate()
                if result:
                    return result
            except Exception as error:  # A transient evaluate failure is retried until the deadline.
                last_error = error
            self.fixture.wait_for_timeout(75)
        raise AssertionError(f"Timed out waiting for {description}: {last_error or 'predicate stayed false'}")

    def snapshot(self):
        return self.sidebar.evaluate(
            """() => {
                const container = document.getElementById('tabs-container');
                const bounds = container?.getBoundingClientRect();
                const headers = [...document.querySelectorAll('#tabs-container .group-header')].map(header => {
                    const rect = header.getBoundingClientRect();
                    return {
                        id: header.dataset.id,
                        title: header.querySelector('.group-title-text')?.textContent ?? '',
                        collapsed: header.classList.contains('collapsed'),
                        top: rect.top,
                        bottom: rect.bottom,
                        visible: Boolean(bounds && rect.bottom > bounds.top && rect.top < bounds.bottom)
                    };
                });
                const rows = [...document.querySelectorAll('#tabs-container .tab-item, #tabs-container .group-header')];
                return {
                    headers,
                    rowCount: rows.length,
                    liveOnlyActive: document.getElementById('show-live-only-btn')?.classList.contains('active') ?? false,
                    childRowCount: rows.filter(row => row.classList.contains('tab-item') && row.classList.contains('indented')).length,
                    visibleChildRowCount: rows.filter(row => {
                        if (!row.classList.contains('tab-item') || !row.classList.contains('indented')) return false;
                        const rect = row.getBoundingClientRect();
                        return Boolean(bounds && rect.bottom > bounds.top && rect.top < bounds.bottom);
                    }).length,
                    totalRows: container?.dataset.totalRows ?? null,
                    renderedRows: container?.dataset.renderedRows ?? null,
                    scrollTop: container?.scrollTop ?? 0
                };
            }"""
        )

    def record(self, name, **details):
        entry = {"name": name, **details}
        self.evidence["steps"].append(entry)
        return entry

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
        self.sidebar.wait_for_load_state()
        self.sidebar.set_viewport_size({"width": 360, "height": 780})
        self.sidebar.wait_for_selector("#tabs-container .tab-item")
        target = self.worker.evaluate("async () => (await chrome.tabs.query({active: true}))[0]")
        self.window_id = target["windowId"]
        self.active_tab_id = target["id"]
        self.wait_until(lambda: self.sidebar.locator("#session-selector").input_value() != "", "session selector")

    def click_live_only(self):
        self.sidebar.locator("#show-live-only-btn").click()
        self.wait_until(
            lambda: self.sidebar.evaluate("document.getElementById('show-live-only-btn')?.classList.contains('active')"),
            "Live Only button active",
        )

    def create_background_group(self, title, count=3, color="blue", tag="group"):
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
        # Wait for the logical group header to exist before renaming it, so Chrome's group
        # creation and metadata update events cannot race against one another in this verifier.
        self.wait_until(
            lambda: self.sidebar.locator("#tabs-container .group-header").count() >= existing_headers + 1,
            f"new group header for {title}",
        )
        # Rename after the header exists and retry if the native update event lands before the
        # background has finished recording the new native-to-logical group link.
        title_selector = f"#tabs-container .group-header .group-title-text:text-is({json.dumps(title)})"
        rename_deadline = time.monotonic() + 10.0
        while time.monotonic() < rename_deadline:
            self.worker.evaluate(
                "({id, title, color}) => chrome.tabGroups.update(id, {title, color})",
                {"id": group_id, "title": title, "color": color},
            )
            self.fixture.wait_for_timeout(120)
            if self.sidebar.locator(title_selector).count() >= 1:
                break
        self.wait_until(lambda: self.sidebar.locator(title_selector).count() >= 1, f"group title {title}")
        group = self.sidebar.evaluate(
            """async ({windowId, groupId, tabIds}) => {
                const tabs = await chrome.tabs.query({windowId});
                const members = tabs.filter(tab => tab.groupId === groupId);
                return {
                    groupId,
                    groupTitle: (await chrome.tabGroups.get(groupId)).title,
                    memberIds: members.map(tab => tab.id),
                    memberActiveFlags: members.map(tab => tab.active),
                    activeTabGroupId: tabs.find(tab => tab.id === tabIds.activeTabId)?.groupId ?? null
                };
            }""",
            {"windowId": self.window_id, "groupId": group_id, "tabIds": {"activeTabId": self.active_tab_id}},
        )
        assert sorted(group["memberIds"]) == sorted(tab_ids), group
        assert group["groupTitle"] == title, group
        assert all(flag is False for flag in group["memberActiveFlags"]), group
        assert group["activeTabGroupId"] == -1, "the group must contain only background tabs, not the active tab"
        return {"group_id": group_id, "tab_ids": tab_ids, "native": group}

    def header(self, title):
        snapshot = self.snapshot()
        return next((header for header in snapshot["headers"] if header["title"] == title), None)

    def wait_header(self, title, collapsed=None, visible=True, timeout=15.0):
        def match():
            header = self.header(title)
            if not header:
                return None
            if collapsed is not None and header["collapsed"] != collapsed:
                return None
            if visible and not header["visible"]:
                return None
            return header
        return self.wait_until(match, f"header {title} collapsed={collapsed} visible={visible}", timeout)

    def toggle_group(self, title):
        locator = self.sidebar.locator(
            f"#tabs-container .group-header:has(.group-title-text:text-is({json.dumps(title)})) .group-toggle"
        )
        locator.click()

    def wait_child_rows(self, count, title):
        self.wait_until(
            lambda: self.snapshot()["childRowCount"] == count,
            f"{count} visible live child rows for {title}",
        )

    def run_normal_collapse_expand(self):
        group = self.create_background_group("Normal Collapse Group", count=3, color="blue", tag="normal")
        self.record("created", native=group["native"], snapshot=self.snapshot())
        self.wait_header("Normal Collapse Group", collapsed=False, visible=True)
        self.wait_child_rows(3, "Normal Collapse Group")
        before = self.snapshot()
        self.sidebar.screenshot(path=str(self.artifacts / "normal-before-collapse.png"))

        self.toggle_group("Normal Collapse Group")
        collapsed_header = self.wait_header("Normal Collapse Group", collapsed=True, visible=True)
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 0, "normal collapsed children hidden")
        after_collapse = self.snapshot()
        assert after_collapse["headers"][0]["id"] == collapsed_header["id"]
        self.sidebar.screenshot(path=str(self.artifacts / "normal-after-collapse.png"))
        self.record("collapsed", before=before, after=after_collapse)

        self.toggle_group("Normal Collapse Group")
        self.wait_header("Normal Collapse Group", collapsed=False, visible=True)
        self.wait_child_rows(3, "Normal Collapse Group")
        after_expand = self.snapshot()
        self.sidebar.screenshot(path=str(self.artifacts / "normal-after-expand.png"))
        self.record("expanded", after=after_expand)

    def run_live_only_collapse_expand(self):
        self.click_live_only()
        group = self.create_background_group("Live Collapse Group", count=3, color="red", tag="livecollapse")
        self.record("created", native=group["native"], snapshot=self.snapshot())
        self.wait_header("Live Collapse Group", collapsed=False, visible=True)
        self.wait_child_rows(3, "Live Collapse Group")
        before = self.snapshot()
        self.sidebar.screenshot(path=str(self.artifacts / "live-before-collapse.png"))

        self.toggle_group("Live Collapse Group")
        collapsed_header = self.wait_header("Live Collapse Group", collapsed=True, visible=True)
        self.wait_until(lambda: self.snapshot()["childRowCount"] == 0, "Live Only collapsed children hidden")
        after_collapse = self.snapshot()
        assert after_collapse["headers"][0]["id"] == collapsed_header["id"]
        assert after_collapse["liveOnlyActive"] is True
        self.sidebar.screenshot(path=str(self.artifacts / "live-after-collapse.png"))
        self.record("collapsed", before=before, after=after_collapse)

        self.toggle_group("Live Collapse Group")
        self.wait_header("Live Collapse Group", collapsed=False, visible=True)
        self.wait_child_rows(3, "Live Collapse Group")
        after_expand = self.snapshot()
        self.sidebar.screenshot(path=str(self.artifacts / "live-after-expand.png"))
        self.record("expanded", after=after_expand)

    def run_live_only_existing_groups(self):
        # Create six groups before reloading the sidebar so its real initial bounded hydration pass
        # can load only its four-group budget; every group header must still remain visible in Live Only.
        titles = [f"PreGroup {index}" for index in range(6)]
        groups = []
        for index, title in enumerate(titles):
            tab_ids = self.worker.evaluate(
                """async ({windowId, url, index}) => {
                    const tabs = [];
                    for (let child = 0; child < 2; child += 1) {
                        tabs.push(await chrome.tabs.create({
                            windowId,
                            url: `${url}?pregroup=${index}&child=${child}`,
                            active: false
                        }));
                    }
                    return tabs.map(tab => tab.id);
                }""",
                {"windowId": self.window_id, "url": self.fixture_url, "index": index},
            )
            group_id = self.worker.evaluate("ids => chrome.tabs.group({tabIds: ids})", tab_ids)
            # Let the native group-created event finish mapping before the rename update.
            self.fixture.wait_for_timeout(120)
            self.worker.evaluate(
                "({id, title}) => chrome.tabGroups.update(id, {title, color: 'blue'})",
                {"id": group_id, "title": title},
            )
            groups.append({"group_id": group_id, "tab_ids": tab_ids})
        self.evidence["created_groups"] = groups
        # The sidebar was opened during prepare() after the groups existed in the native window,
        # so reload it now to exercise the real initial bounded load of the pre-existing session.
        self.sidebar.reload()
        self.sidebar.wait_for_load_state()
        self.sidebar.wait_for_selector("#tabs-container .tab-item")
        self.click_live_only()
        self.wait_until(
            lambda: len(self.snapshot()["headers"]) >= len(titles),
            "all pre-existing group headers visible in Live Only",
        )
        headers = self.snapshot()["headers"]
        visible_titles = sorted(header["title"] for header in headers if header["visible"])
        assert visible_titles == sorted(titles), headers
        self.sidebar.screenshot(path=str(self.artifacts / "live-existing-groups.png"))
        self.record("all_groups_visible", snapshot=self.snapshot())

    def run_live_only_new_background_group(self):
        self.click_live_only()
        group = self.create_background_group("Background Group", count=3, color="green", tag="newbackground")
        self.record("created", native=group["native"], snapshot=self.snapshot())
        self.wait_header("Background Group", collapsed=False, visible=True)
        self.wait_child_rows(3, "Background Group")
        assert self.snapshot()["liveOnlyActive"] is True
        self.sidebar.screenshot(path=str(self.artifacts / "live-new-background-group.png"))

        # Reloading the sidebar must re-render the durable group and its background-created children.
        self.sidebar.reload()
        self.sidebar.wait_for_load_state()
        self.sidebar.wait_for_selector("#tabs-container .tab-item")
        self.wait_header("Background Group", collapsed=None, visible=True)
        self.wait_child_rows(3, "Background Group")
        self.record("after_sidebar_reload", snapshot=self.snapshot())
        self.sidebar.screenshot(path=str(self.artifacts / "live-new-background-reload.png"))

    def run(self):
        getattr(self, f"run_{self.flow}")()
        assert self.evidence["page_errors"] == [], self.evidence["page_errors"]
        page_errors = [
            entry for source in ("worker_console", "page_console")
            for entry in self.evidence[source] if entry["type"] == "error"
        ]
        assert page_errors == [], page_errors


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
    parser.add_argument("--extension-dir", type=Path, default=DEFAULT_EXTENSION_DIR,
                        help="Extension src directory to load (defaults to this checkout's src)")
    parser.add_argument("--executable-path", type=Path, default=None)
    args = parser.parse_args()
    if not args.artifacts_dir.is_dir():
        parser.error("--artifacts-dir must already exist")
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
                    # Keep the disposable profile prefix short so nested Chromium/IndexedDB paths
                    # stay below Windows path limits inside the caller-provided evidence directory.
                    with ChromiumProfile(prefix="gv-", dir=str(artifacts)) as profile:
                        context = playwright.chromium.launch_persistent_context(
                            profile,
                            headless=args.headless,
                            channel="chromium",
                            viewport={"width": 1100, "height": 900},
                            executable_path=executable,
                            ignore_default_args=["--disable-extensions"],
                            args=[
                                f"--disable-extensions-except={extension_dir}",
                                f"--load-extension={extension_dir}",
                            ],
                        )
                        context.set_default_timeout(15000)
                        check = GroupVisibilityCheck(context, folder, flow)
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
                                    "verify_sidebar_group_visibility.py": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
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

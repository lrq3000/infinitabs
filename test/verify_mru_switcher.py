"""Exercise the unpacked MRU extension in real Chromium against a repository-backed MV3 worker harness.

The test copies src/ into an isolated temporary extension directory and replaces only the temporary copy's
service worker with test/mru/browser-background-harness.js, which constructs the real LogicalRepository,
SessionService, src/mru/wiring.js createMruChromeAdapter port and IndexedDB. No bookmark API is ever seeded or
read; chrome.bookmarks is instrumented as a tripwire. Gesture, release-barrier, popup, sidebar, options and
recovery flows exercise real extension pages in a disposable Chromium profile under --artifacts-dir.
"""
import argparse
import json
import re
import shutil
import sys
import tempfile
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright, Error as PlaywrightError
from verify_active_tab_reload import FixtureHandler, ActiveTabReloadCheck, ChromiumProfile
from native_shortcut_driver import NativeShortcutDriver


class MruCheck(ActiveTabReloadCheck):
    def prepare(self, fixture_url, names="ABC"):
        self.worker = (self.context.service_workers or [None])[0]
        if self.worker is None:
            self.worker = self.context.wait_for_event("serviceworker")
        extension_id = urlparse(self.worker.url).netloc
        self.evidence["extension_id"] = extension_id
        self.fixture = self.context.pages[0]
        self.sidebar_url = f"chrome-extension://{extension_id}/sidebar.html"
        self.fixture_url = fixture_url
        self.fixture.goto(fixture_url + "?A")
        self.fixture.bring_to_front()
        target = self.worker.evaluate("async () => (await chrome.tabs.query({active: true}))[0]")
        self.tab_id, self.window_id = target["id"], target["windowId"]
        self.pages = {"A": self.fixture}
        self.live_ids = {"A": self.tab_id}
        for name in names:
            if name == "A":
                continue
            url = fixture_url + "?" + name
            with self.context.expect_page() as opened:
                tab = self.worker.evaluate("""args => chrome.tabs.create({
                    windowId: args.windowId, url: args.url, active: false
                })""", {"windowId": self.window_id, "url": url})
            self.live_ids[name] = tab["id"]
            page = opened.value
            page.wait_for_load_state()
            self.pages[name] = page
            self.wait_until(lambda tab_id=tab["id"], expected=url: any(
                entry["id"] == tab_id and entry["url"] == expected
                for entry in self.worker.evaluate("() => chrome.tabs.query({})")
            ), f"fixture tab {name} loaded")
        self.open_sidebar()
        self.wait_until(lambda: self.sidebar.locator("#session-selector").is_visible(), "sidebar initialized")
        urls = {name: fixture_url + "?" + name for name in "ABCDEF"}
        seeded = self.send_message({"type": "TEST_SEED", "windowId": self.window_id, "urls": urls})
        assert not seeded.get("error"), seeded
        self.logical_ids = dict(seeded["logicalIds"])
        self.session_ids = dict(seeded["sessionIds"])
        self.live_ids.update(seeded.get("liveTabIds", {}))
        self.fixture.bring_to_front()
        self.wait_until(lambda: self.query().get("context", {}).get("sourceSessionId") == self.session_ids["source"], "source session bound")
        self.assert_zero_bookmark_calls("initial seed")

    def assert_zero_bookmark_calls(self, label):
        state = self.send_message({"type": "TEST_STATE"})
        bookmarks = state.get("bookmarks", {})
        self.evidence.setdefault("bookmark_calls", []).append({"stage": label, **bookmarks})
        if bookmarks.get("instrumented"):
            assert bookmarks.get("calls") == [], f"MRU made chrome.bookmarks calls at {label}: {bookmarks.get('calls')}"

    def send_message(self, message):
        return super().send_message(message)

    def query(self, **options):
        response = self.send_message({"type": "MRU_QUERY", "sourceWindowId": self.window_id, **options})
        assert "error" not in response, response
        return response

    def wait_idle(self):
        result = self.send_message({"type": "TEST_WAIT_IDLE"})
        assert result.get("idle") and not result.get("error"), result

    def state(self):
        result = self.send_message({"type": "TEST_STATE"})
        assert "error" not in result, result
        return result

    def node(self, name):
        result = self.send_message({"type": "TEST_NODE", "logicalId": self.logical_ids[name]})
        assert "error" not in result, result
        return result

    def container_items(self, container_id):
        result = self.send_message({"type": "TEST_CONTAINER_PAGE", "containerId": container_id})
        assert "error" not in result, result
        return result["items"]

    def live_id(self, name):
        live = self.node(name)["liveTabIds"]
        return live[0] if live else None

    def refresh_live_ids(self, name):
        live = self.node(name)["liveTabIds"]
        if live:
            self.live_ids[name] = live[0]
        else:
            self.live_ids.pop(name, None)

    def select_native(self, name):
        tab_id = self.live_ids[name]
        self.sidebar.evaluate("async id => { const tab = await chrome.tabs.get(id); await chrome.windows.update(tab.windowId, {focused:true}); await chrome.tabs.update(id, {active:true}); }", tab_id)
        logical_id = self.logical_ids[name]
        if self.evidence.get("headless"):
            # Headless Chromium reports every window focused and does not emit windows.onFocusChanged; a real user focusing an already-active tab in another window would trigger that focus observer. Mirror only that missing native event here.
            self.send_message({"type": "TEST_OBSERVE_VISIT", "logicalId": logical_id, "windowId": self.window_id if any(self.node(name)["liveTabIds"]) else None})
        self.wait_until(lambda: self.query().get("context", {}).get("currentLogicalId") == logical_id, f"native focus {name}")
        self.wait_until(lambda: (lambda visits: bool(visits) and visits[0]["logicalId"] == logical_id)(self.state()["visits"]), f"visit recorded for {name}")

    def active_native_tab(self, window_id=None):
        target_window = self.window_id if window_id is None else window_id
        return self.worker.evaluate("async windowId => { const [tab] = await chrome.tabs.query({windowId, active: true}); return tab; }", target_window)

    def configure_popup(self, popup):
        popup.set_viewport_size({"width": 520, "height": 480})
        popup.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error)))
        expect(popup.locator("h1")).to_have_text("Recent tabs")
        expect(popup.get_by_role("combobox", name="Search recent tabs")).to_be_visible()
        return popup

    def ensure_recent_open(self):
        if self.sidebar.locator("#recent-tabs-container").is_hidden():
            self.sidebar.locator("#recent-tabs-btn").click()
        expect(self.sidebar.locator("#recent-tabs-container")).to_be_visible()
        expect(self.sidebar.locator("#recent-tabs-container [role=option]").first).to_be_visible()

    def open_popup(self):
        self.ensure_recent_open()
        with self.context.expect_page() as opened:
            self.sidebar.locator("#open-switcher-btn").click()
        return self.configure_popup(opened.value)

    def open_keyboard_popup(self):
        context = self.query()["context"]
        with self.context.expect_page() as opened:
            result = self.send_message({**context, "type": "MRU_OPEN", "keyboard": True})
        assert result.get("success"), result
        popup = self.configure_popup(opened.value)
        gesture = self.send_message({"type": "MRU_POPUP_CONTEXT", "sourceWindowId": context["sourceWindowId"]})["gesture"]
        return popup, gesture

    def close_with_key(self, popup, key):
        try:
            popup.keyboard.press(key)
        except PlaywrightError:
            if not popup.is_closed():
                raise
        self.wait_until(lambda: popup.is_closed(), f"{key} closes switcher")

    def press_maybe_closing(self, popup, locator, key):
        try:
            locator.press(key)
        except PlaywrightError:
            # Enter can activate and dismiss the popup window before the trailing synthetic keyup is delivered.
            if not popup.is_closed():
                raise

    def ensure_abc_order(self):
        for name in "ABC":
            self.select_native(name)

    def transient_popup(self):
        self.ensure_abc_order()
        self.ensure_recent_open()
        source = self.pages["C"]
        popup = self.open_popup()
        expect(popup.locator(".mru-popup-header")).to_be_hidden()
        if self.evidence.get("headless"):
            # Headless Chromium reports every window as focused and does not dispatch native windows.onFocusChanged;
            # document Escape dismissal remains testable here, while native focus-loss dismissal runs in headed mode and Node unit tests.
            self.close_with_key(popup, "Escape")
            self.evidence.setdefault("headless_focus_limitations", []).append("native outside-focus closure requires headed Chromium")
        else:
            source.bring_to_front()
            self.select_native("C")
            source.locator("body").click()
            self.wait_until(lambda: popup.is_closed(), "outside focus closes mouse-opened switcher")
            assert self.active_native_tab()["id"] == self.live_ids["C"]

        popup, _ = self.open_keyboard_popup()
        popup.keyboard.down("Control")
        popup.get_by_role("combobox", name="Search recent tabs").click()
        if self.evidence.get("headless"):
            self.close_with_key(popup, "Escape")
        else:
            source.bring_to_front()
            self.select_native("C")
            source.locator("body").click()
            self.wait_until(lambda: popup.is_closed(), "outside focus closes pointer-disarmed switcher")
            assert self.active_native_tab()["id"] == self.live_ids["C"]

        popup, _ = self.open_keyboard_popup()
        expect(popup.locator('[aria-selected="true"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        popup.keyboard.down("Control")
        popup.keyboard.down("ArrowUp")
        expect(popup.locator('[aria-selected="true"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        popup.keyboard.up("Control")
        assert not popup.is_closed(), "Ctrl release committed while an observed arrow was still held"
        popup.screenshot(path=str(self.artifacts / "transient-popup-held-arrow.png"))
        try:
            popup.keyboard.up("ArrowUp")
        except PlaywrightError:
            if not popup.is_closed():
                raise
        self.wait_until(lambda: popup.is_closed(), "last observed key release dismisses switcher")
        self.wait_until(lambda: self.active_native_tab()["id"] == self.live_ids["C"], "held arrow release switches to C")
        self.wait_idle()
        assert self.active_native_tab()["id"] == self.live_ids["C"]
        self.evidence["flows"].append({"name": "transient-header-outside-focus-manual-disarmed-and-last-key-release", "status": "pass"})

    def gesture_transport(self):
        self.ensure_abc_order()
        popup, _ = self.open_keyboard_popup()
        selected = popup.locator('[aria-selected="true"]')
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        popup.screenshot(path=str(self.artifacts / "held-recent-switcher.png"))
        popup.keyboard.down("Control")
        popup.keyboard.press("ArrowUp")
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        assert self.active_native_tab()["id"] == self.live_ids["C"], "Held navigation activated before release"
        try:
            popup.keyboard.up("Control")
        except PlaywrightError:
            if not popup.is_closed():
                raise
        self.wait_until(lambda: popup.is_closed(), "acknowledged Ctrl release closes switcher")
        self.wait_idle()
        assert self.active_native_tab()["id"] == self.live_ids["C"]

        self.ensure_abc_order()
        popup, _ = self.open_keyboard_popup()
        expect(popup.locator('[aria-selected="true"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        popup.keyboard.down("Control")
        try:
            popup.keyboard.up("Control")
        except PlaywrightError:
            if not popup.is_closed():
                raise
        self.wait_until(lambda: popup.is_closed() and self.active_native_tab()["id"] == self.live_ids["B"], "default previous selection and acknowledged Ctrl release switch to B")
        self.wait_idle()
        assert self.active_native_tab()["id"] == self.live_ids["B"]
        popup_flow_transport = "real-runtime-gesture-held-reverse-and-release"
        self.evidence["flows"].append({"name": popup_flow_transport, "status": "pass"})

        self.select_native("C")
        popup, _ = self.open_keyboard_popup()
        popup.keyboard.down("Control")
        self.close_with_key(popup, "Control+Escape")
        assert self.active_native_tab()["id"] == self.live_ids["C"], "Ctrl+Escape committed instead of cancelling"

        self.ensure_abc_order()
        popup, _ = self.open_keyboard_popup()
        expect(popup.locator('[aria-selected="true"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        popup.keyboard.down("Control")
        popup.locator('[data-key="tab:' + self.logical_ids["B"] + '"] .live-indicator-wrapper').click()
        self.wait_until(lambda: not self.node("B")["liveTabIds"], "row action unmounts B during held gesture")
        popup.keyboard.up("Control")
        assert not popup.is_closed(), "Row action did not disarm the held gesture"
        assert self.active_native_tab()["id"] == self.live_ids["C"]
        popup.locator('[data-key="tab:' + self.logical_ids["A"] + '"]').click()
        self.wait_until(lambda: popup.is_closed() and self.active_native_tab()["id"] == self.live_ids["A"], "clicking selects A during keyboard mode")
        self.wait_idle()
        assert self.active_native_tab()["id"] == self.live_ids["A"]
        context = self.query()["context"]
        result = self.send_message({**context, "type": "MRU_ACTIVATE", "key": "tab:" + self.logical_ids["B"]})
        assert result.get("success"), result
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "B remounted after row-action test")
        self.refresh_live_ids("B")
        self.ensure_abc_order()
        self.evidence["flows"].append({"name": "held-cancel-pointer-disarm-and-click-activation", "status": "pass"})

    def native_hotkeys(self):
        if sys.platform != "win32":
            self.evidence["native_shortcuts"] = {"status": "not tested", "reason": "Native accelerator driver is Windows-only; DOM and command-handler checks remain separate."}
            return
        self.ensure_abc_order()
        source = self.pages["C"]
        marker = "InfiniTabs hotkeys QA " + self.artifacts.name
        source.evaluate("title => document.title = title", marker)
        source.bring_to_front()
        driver = NativeShortcutDriver(marker)
        active_before = self.active_native_tab()["id"]
        try:
            driver.send(0x11)
            with self.context.expect_page() as opened:
                driver.press(0x28)
            popup = self.configure_popup(opened.value)
            selected = popup.locator('[aria-selected="true"]')
            expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
            driver.press(0x28)
            expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["A"])
            driver.press(0x26)
            expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
            assert self.active_native_tab()["id"] == active_before, "Held navigation activated before release"
            popup.screenshot(path=str(self.artifacts / "native-held-recent-switcher.png"))
            driver.send(0x11, release=True)
            self.wait_until(lambda: popup.is_closed() and self.active_native_tab()["id"] == self.live_ids["B"], "native Ctrl release switches to B")
            self.evidence["native_shortcuts"] = {"status": "pass", "opening": "native Windows Ctrl+Down", "commit": "native Ctrl release"}
        finally:
            driver.release_owned_keys()

    def hotkeys(self):
        self.ensure_abc_order()
        options = self.context.new_page()
        options.goto(self.sidebar_url.replace("sidebar.html", "options.html"))
        options.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error)))
        newer = options.locator('[data-hotkey-id="mru-newer"] button:not([data-reset])')
        opener = options.locator('[data-hotkey-id="open-mru-switcher"] button')
        expect(newer).to_have_text("Ctrl+Up")
        actual = options.evaluate("async () => (await chrome.commands.getAll()).find(command => command.name === 'open-mru-switcher').shortcut")
        expect(opener).to_have_text(actual or "Not assigned")
        normalized = options.evaluate("async binding => (await import('./hotkeys/registry.js')).HotkeyChord.normalize(binding)", actual)
        assert normalized == "Ctrl+Down", f"New profile did not register Ctrl+Down: {actual}"
        newer.click()
        options.keyboard.press("Control+Space")
        expect(newer).to_have_text("Ctrl+Space")
        expect(options.locator("#hotkeys-status")).to_have_text("Shortcut saved.")
        options.reload()
        expect(newer).to_have_text("Ctrl+Space")
        newer.click()
        options.keyboard.press("Enter")
        expect(options.locator("#hotkeys-status")).to_contain_text("already assigned")
        options.keyboard.press("Escape")
        expect(newer).to_have_text("Ctrl+Space")
        for width in (800, 360):
            options.set_viewport_size({"width": width, "height": 820})
            assert options.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"Hotkey settings overflow at {width}px"
        options.close()

        self.ensure_abc_order()
        self.ensure_recent_open()
        popup = self.open_popup()
        search = popup.get_by_role("combobox", name="Search recent tabs")
        selected = popup.locator('[aria-selected="true"]')
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        search.press("Control+ArrowUp")
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        search.press("Control+Space")
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        assert not popup.is_closed(), "Ctrl+Space was reverse navigation, not a native opening gesture"
        popup.screenshot(path=str(self.artifacts / "hotkey-remapped-switcher.png"))
        self.close_with_key(popup, "Control+Escape")

        options = self.context.new_page()
        options.goto(self.sidebar_url.replace("sidebar.html", "options.html"))
        options.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error)))
        options.get_by_role("button", name="Reset shortcut: Select newer recent tab", exact=True).click()
        expect(options.locator('[data-hotkey-id="mru-newer"] button:not([data-reset])')).to_have_text("Ctrl+Up")
        with self.context.expect_page() as native_editor:
            options.locator('[data-hotkey-id="open-mru-switcher"] button').click()
        expect(native_editor.value).to_have_url("chrome://extensions/shortcuts")
        native_editor.value.close()
        options.close()
        self.evidence["flows"].append({"name": "hotkey-settings-capture-reset-persistence-native-editor-and-popup-remapping", "status": "pass"})

    def sidebar_mru_ui(self):
        self.ensure_abc_order()
        self.ensure_recent_open()
        rows = self.sidebar.locator("#recent-tabs-container [role=option]")
        selected = self.sidebar.locator('#recent-tabs-container [aria-selected="true"]')
        current = self.sidebar.locator('#recent-tabs-container [aria-current="page"]')
        expect(rows.first).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        expect(current).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        expect(self.sidebar.locator("#recent-tabs-container .group-header, #recent-tabs-container .group-color-line, #recent-tabs-container .indented")).to_have_count(0)
        recent_input = self.sidebar.get_by_role("combobox", name="Search recent tabs")
        active_before = self.active_native_tab()["id"]
        recent_input.press("ArrowDown")
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["A"])
        recent_input.press("ArrowUp")
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        recent_input.fill("?A")
        expect(rows).to_have_count(1)
        expect(selected).to_have_attribute("data-key", "tab:" + self.logical_ids["A"])
        recent_input.fill("")
        expect(rows).to_have_count(3)
        assert self.active_native_tab()["id"] == active_before, "Result navigation activated a tab"
        sessions_before = self.state()["sessions"]
        self.ensure_recent_open()
        popup = self.open_popup()
        expect(popup.locator("[role=option]").first).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        expect(popup.locator('[aria-current="page"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["C"])
        expect(popup.locator('[aria-selected="true"]')).to_have_attribute("data-key", "tab:" + self.logical_ids["B"])
        popup.screenshot(path=str(self.artifacts / "switcher-popup.png"))
        assert popup.get_by_role("combobox", name="Search recent tabs").evaluate("input => input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,cancelable:true,bubbles:true}))"), "IME confirmation was intercepted instead of being left to composition"
        popup.get_by_role("combobox", name="Search recent tabs").press("ArrowDown")
        self.press_maybe_closing(popup, popup.get_by_role("combobox", name="Search recent tabs"), "Enter")
        self.wait_until(lambda: popup.is_closed() and self.active_native_tab()["id"] == self.live_ids["A"], "keyboard activation and popup close")
        self.wait_idle()
        assert self.active_native_tab()["id"] == self.live_ids["A"]
        assert len(self.state()["sessions"]) == len(sessions_before), "Switcher created a phantom session"
        self.assert_zero_bookmark_calls("sidebar and popup MRU UI")
        self.evidence["flows"].append({"name": "sidebar-and-popup-mru-rows-navigation-search-ime-and-scope", "status": "pass"})

    def saved_session_and_concurrent_window(self):
        self.ensure_abc_order()
        source_session = self.session_ids["source"]
        sessions_before = len(self.state()["sessions"])
        result, unrelated = self.sidebar.evaluate("""async args => Promise.all([
            chrome.runtime.sendMessage({type:'MRU_ACTIVATE', sourceWindowId: args.sourceWindowId, sourceSessionId: args.sourceSessionId, key:'tab:' + args.logicalId}),
            chrome.windows.create({url: args.url, focused: false})
        ])""", {"sourceWindowId": self.window_id, "sourceSessionId": source_session, "logicalId": self.logical_ids["D"], "url": self.fixture_url + "?unrelated"})
        assert result.get("success"), result
        self.wait_until(lambda: bool(self.node("D")["liveTabIds"]), "saved session logical tab mounted")
        bindings = self.wait_until(lambda: (lambda value: value if self.session_ids["saved"] in value.values() else None)(
            self.sidebar.evaluate("async () => (await chrome.storage.local.get('windowToSession')).windowToSession || {}")), "saved session window bound")
        assert bindings[str(self.window_id)] == source_session, "Cross-session MRU replaced the caller's session"
        assert len(self.state()["sessions"]) == sessions_before, "Bridge created a phantom session"
        destination = next(int(window_id) for window_id, session_id in bindings.items() if session_id == self.session_ids["saved"])
        assert self.sidebar.evaluate("id => chrome.windows.get(id)", destination)["focused"], "Mounted saved-session result did not focus its destination window"
        tabs = self.send_message({"type": "TEST_LIVE_TABS"})["tabs"]
        assert not any("mru/popup.html" in (tab.get("url") or "") for tab in tabs), "Internal bridge tab remained after mounting"
        self.evidence["flows"].append({"name": "saved-session-bridge-and-unrelated-window", "status": "pass"})
        self.unrelated_window_id = unrelated["id"]
        self.saved_window_id = destination
        # Close the unrelated fixture window; it is not bound to any session.
        try:
            self.worker.evaluate("id => chrome.windows.remove(id)", unrelated["id"])
        except PlaywrightError:
            pass

    def _visit_and_delete_saved_tab(self, name, observe_visits=True):
        self.ensure_abc_order()
        context = self.query()["context"]
        result = self.send_message({**context, "type": "MRU_ACTIVATE", "key": "tab:" + self.logical_ids[name]})
        assert result.get("success"), result
        self.wait_until(lambda: bool(self.node(name)["liveTabIds"]), f"saved tab {name} mounted")
        self.refresh_live_ids(name)
        self.wait_until(lambda: any(item["logicalId"] == self.logical_ids[name] for item in self.state()["visits"]), f"saved tab {name} visited")
        self.select_native("C")

    def row_controls_and_recovery(self):
        self.ensure_abc_order()
        self.ensure_recent_open()
        rows = self.sidebar.locator("#recent-tabs-container")
        row = lambda name: rows.locator("[data-key='tab:" + self.logical_ids[name] + "']")
        # Unmount B from the sidebar recent row.
        active_id = self.active_native_tab()["id"]
        self.sidebar.evaluate("() => { globalThis.rowActivations=[]; chrome.tabs.onActivated.addListener(info => rowActivations.push(info.tabId)); }")
        self.sidebar.mouse.move(0, 0)
        expect(row("B").locator(".tab-delete-btn")).to_be_hidden()
        row("B").hover()
        expect(row("B").locator(".tab-delete-btn")).to_be_visible()
        row("B").locator(".live-indicator-wrapper").click()
        self.wait_until(lambda: not self.node("B")["liveTabIds"], "Recent B unmounted")
        expect(row("B").locator(".live-indicator-wrapper")).to_be_disabled()
        assert self.node("B")["node"] is not None, "Unmount must preserve the logical tab"
        assert self.active_native_tab()["id"] == active_id
        assert self.sidebar.evaluate("rowActivations") == [], "Unmounting an inactive row activated a tab"
        original_a = self.logical_ids["A"]
        stale = self.send_message({**self.query()["context"], "type": "MRU_UNMOUNT", "key": "tab:" + self.logical_ids["B"]})
        assert stale.get("success"), stale
        assert self.logical_ids["A"] == original_a, "A no-op unmount invalidated normal row identities"
        # Remount B through MRU activation and keep its new native identity.
        context = self.query()["context"]
        assert self.send_message({**context, "type": "MRU_ACTIVATE", "key": "tab:" + self.logical_ids["B"]}).get("success")
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "B remounted")
        self.refresh_live_ids("B")
        self.select_native("C")
        # Live Only is shared between the sidebar toggle and the switcher popup.
        self.ensure_recent_open()
        row("B").locator(".live-indicator-wrapper").click()
        self.wait_until(lambda: not self.node("B")["liveTabIds"], "B unmounted for Live Only")
        self.sidebar.locator("#show-live-only-btn").click()
        self.wait_until(lambda: self.query()["context"]["liveOnly"], "Live Only active")
        expect(row("B")).to_have_count(0)
        popup = self.open_popup()
        expect(popup.locator(".mru-live-toggle")).to_have_attribute("aria-pressed", "true")
        popup.locator(".mru-live-toggle").click()
        self.wait_until(lambda: not self.query()["context"]["liveOnly"], "popup changed shared filter")
        expect(self.sidebar.locator("#show-live-only-btn")).not_to_have_class("active")
        popup.close()
        self.ensure_recent_open()
        expect(row("B")).to_be_visible()
        assert self.send_message({**self.query()["context"], "type": "MRU_ACTIVATE", "key": "tab:" + self.logical_ids["B"]}).get("success")
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "B remounted after Live Only")
        self.refresh_live_ids("B")
        self.select_native("C")

        # Visit saved tabs D, E, F (bound saved window already exists from D), then exercise all-session rows.
        self._visit_and_delete_saved_tab("E")
        self._visit_and_delete_saved_tab("F")
        self.ensure_recent_open()
        popup = self.open_popup()
        popup.get_by_label("Recent tab scope").select_option("all")
        row_e = popup.locator("[data-key='tab:" + self.logical_ids["E"] + "']")
        row_f = popup.locator("[data-key='tab:" + self.logical_ids["F"] + "']")
        expect(row_e).to_be_visible()
        expect(row_f).to_be_visible()
        expect(row_e).to_have_attribute("title", self.fixture_url + "?E" + "\nSession: Saved")
        expect(row_e).to_have_accessible_name(re.compile(re.escape("Saved")))
        row_e.hover()
        expect(row_e.locator(".tab-delete-btn")).to_have_accessible_name(re.compile(re.escape("Session: Saved")))
        # Deletion before opt-in must retain no recovery payload.
        popup.once("dialog", lambda dialog: dialog.dismiss())
        row_f.hover()
        row_f.locator(".tab-delete-btn").click()
        expect(row_f).to_be_visible()
        assert self.node("F")["node"] is not None
        popup.once("dialog", lambda dialog: dialog.accept())
        row_f.hover()
        row_f.locator(".tab-delete-btn").click()
        expect(row_f).to_have_count(0)
        self.wait_until(lambda: self.node("F")["node"] is None, "saved F deleted logically")
        assert self.send_message({"type": "MRU_RECOVERY_STATUS"}) == {"enabled": False, "count": 0}
        persisted = self.sidebar.evaluate("async () => Object.fromEntries(Object.entries(await chrome.storage.local.get(null)).filter(([key]) => key.startsWith('mru.v1.')))")
        assert "?F" not in json.dumps(persisted), persisted
        # Opt in through the shipped options page in a background target so opening it does not steal focus from the popup under test.
        cdp = self.context.new_cdp_session(self.fixture)
        try:
            with self.context.expect_page() as opened:
                cdp.send("Target.createTarget", {"url": self.sidebar_url.replace("sidebar.html", "options.html"), "background": True})
        finally:
            cdp.detach()
        options = opened.value
        options.on("pageerror", lambda error: self.evidence["page_errors"].append(str(error)))
        expect(options.locator("#mru-recovery-checkbox")).to_be_enabled()
        options.locator("#mru-recovery-checkbox").check()
        self.wait_until(lambda: self.send_message({"type": "MRU_RECOVERY_STATUS"})["enabled"], "recovery opt-in")
        options.close()
        row_e.hover()
        popup.once("dialog", lambda dialog: dialog.accept())
        row_e.locator(".tab-delete-btn").click()
        expect(row_e).to_have_count(0)
        self.wait_until(lambda: self.send_message({"type": "MRU_RECOVERY_STATUS"})["count"] == 1, "opted-in deleted E recovery")
        assert self.node("E")["node"] is None
        root_before = [item["logicalId"] for item in self.container_items(self.session_ids["saved"])]
        deleted = next(row for row in self.query(allSessions=True)["items"] if row.get("deleted"))
        expect(popup.locator("[data-key='" + deleted["key"] + "']")).to_have_count(1)
        # Restore from the popup deleted row: dismisses popup, appends a fresh logical node in the saved session root, mounts/focuses it.
        popup.locator("[data-key='" + deleted["key"] + "']").click()
        self.wait_until(lambda: popup.is_closed(), "restoring deleted row closes popup")
        self.wait_idle()
        self.wait_until(lambda: self.send_message({"type": "MRU_RECOVERY_STATUS"})["count"] == 0, "recovery completion")
        root_after = self.container_items(self.session_ids["saved"])
        assert [item["logicalId"] for item in root_after[:-1]] == root_before, "Recovery changed existing root placement"
        restored = root_after[-1]
        assert restored["kind"] == "tab"
        assert restored["containerId"] == self.session_ids["saved"]
        assert restored["url"].endswith("?E") and restored["title"] == "Saved E"
        assert restored["logicalId"] != self.logical_ids["E"], "Recovery must assign a fresh logical identity"
        self.logical_ids["E"] = restored["logicalId"]
        self.wait_until(lambda: bool(self.node("E")["liveTabIds"]), "restored E mounted")
        self.refresh_live_ids("E")
        active = self.active_native_tab(self.saved_window_id)
        assert (active.get("url") or "").endswith("?E"), "Restored logical tab was not mounted/focused"
        self.evidence["flows"].append({"name": "shared-row-controls-confirmation-live-only-and-recovery-append", "status": "pass"})
        self.select_native("C")

    def external_canonical_changes(self):
        self.ensure_abc_order()
        if self.query()["context"]["liveOnly"]:
            self.sidebar.locator("#show-live-only-btn").click()
            self.wait_until(lambda: not self.query()["context"]["liveOnly"], "Live Only cleared before canonical edit")
        context = self.query()["context"]
        unmount = self.send_message({**context, "type": "MRU_UNMOUNT", "key": "tab:" + self.logical_ids["B"]})
        assert unmount.get("success"), unmount
        self.wait_until(lambda: not self.node("B")["liveTabIds"], "B unmounted before canonical edit")
        edited_url = self.fixture_url + "?canonical-edit"
        updated = self.send_message({"type": "TEST_UPDATE_TAB", "logicalId": self.logical_ids["B"], "url": edited_url, "title": "Edited B"})
        assert updated.get("node", {}).get("url") == edited_url
        result = self.send_message({"type": "MRU_ACTIVATE", "sourceWindowId": self.window_id, "sourceSessionId": self.session_ids["source"], "key": "tab:" + self.logical_ids["B"]})
        assert result.get("success"), result
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "edited B mounted")
        self.refresh_live_ids("B")
        active = self.active_native_tab()
        assert active["url"] == edited_url, "MRU mounted stale URL after canonical edit"
        # Move B to the saved session and verify activation mounts/focuses its canonical destination window.
        self.send_message({**self.query()["context"], "type": "MRU_UNMOUNT", "key": "tab:" + self.logical_ids["B"]})
        self.wait_until(lambda: not self.node("B")["liveTabIds"], "B unmounted before session move")
        moved = self.send_message({"type": "TEST_MOVE_TAB", "logicalId": self.logical_ids["B"], "targetContainerId": self.session_ids["saved"]})
        assert moved["node"]["sessionId"] == self.session_ids["saved"]
        result = self.send_message({"type": "MRU_ACTIVATE", "sourceWindowId": self.window_id, "sourceSessionId": self.session_ids["source"], "key": "tab:" + self.logical_ids["B"]})
        assert result.get("success"), result
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "moved B mounted in saved window")
        self.refresh_live_ids("B")
        tabs = self.send_message({"type": "TEST_LIVE_TABS"})
        moved_tab = next(tab for tab in tabs["tabs"] if tab["id"] == self.live_ids["B"])
        assert moved_tab["url"] == edited_url
        saved_window = next(window for window in tabs["windows"] if window["id"] == moved_tab["windowId"])
        assert saved_window["focused"], "Existing destination window was not focused"
        # Move B back to the source session and unmount it to keep the source window state clean.
        self.send_message({"type": "TEST_MOVE_TAB", "logicalId": self.logical_ids["B"], "targetContainerId": self.session_ids["source"]})
        self.send_message({**self.query()["context"], "type": "MRU_UNMOUNT", "key": "tab:" + self.logical_ids["B"]})
        self.select_native("A")
        self.send_message({"type": "MRU_ACTIVATE", "sourceWindowId": self.window_id, "sourceSessionId": self.session_ids["source"], "key": "tab:" + self.logical_ids["B"]})
        self.wait_until(lambda: bool(self.node("B")["liveTabIds"]), "B remounted in source")
        self.refresh_live_ids("B")
        self.evidence["flows"].append({"name": "external-url-edit-and-canonical-session-move", "status": "pass"})

    def benchmark_large_history(self):
        self.evidence["benchmark"] = self.sidebar.evaluate("""async () => {
            const {RecencyStore,RecoveryStore}=await import(chrome.runtime.getURL('mru/store.js'));
            const {MruService}=await import(chrome.runtime.getURL('mru/service.js'));
            const {MruView,MruClient}=await import(chrome.runtime.getURL('mru/view.js'));
            const values={}, tabs=[];
            for(let i=0;i<10000;i++) { const id=String(i); values['mru.v1.visit.'+id]={logicalId:id,lastViewedAt:i,sequence:i}; tabs.push({logicalId:id,sessionId:'fixture',title:'Fixture '+i,url:'about:blank#'+i,liveTabIds:[]}); }
            const storage={get:async()=>values,set:async()=>{},remove:async()=>{}};
            const recencyStore=new RecencyStore({storage}), recoveryStore=new RecoveryStore({storage});
            await Promise.all([recencyStore.ready(),recoveryStore.ready()]);
            const service=new MruService({recencyStore,recoveryStore}); service.setCatalog(tabs);
            const durations=[];
            for(let i=0;i<20;i++) { const start=performance.now(); const result=await service.query({allSessions:true,query:'fixture 9876'}); durations.push(performance.now()-start); if(result.items[0]?.logicalId!=='9876') throw Error('Wrong benchmark search result'); }
            const root=document.createElement('div');root.style.height='400px'; document.body.append(root);
            const nativeClient=new MruClient(chrome);
            const client={request:message=>service.query({...message,allSessions:true}),faviconUrl:url=>nativeClient.faviconUrl(url)};
            const view=new MruView({root,client,context:{sourceWindowId:1,sourceSessionId:'fixture'}});
            const start=performance.now(); await view.mount(); const renderMs=performance.now()-start;
            const rendered=root.querySelectorAll('[role=option]').length;
            if(rendered!==50 || view.controller.total!==10000) throw Error('Unbounded or incomplete result rendering');
            view.dispose();root.remove();durations.sort((a,b)=>a-b);
            return {candidates:10000,iterations:20,medianQueryMs:durations[10],p95QueryMs:durations[18],initialRenderMs:renderMs,renderedRows:rendered,fixture:'synthetic production service/view with logicalId keys; not 10,000 native tabs'};
        }""")
        self.evidence["flows"].append({"name": "large-history-cached-search-and-paged-dom", "status": "pass"})

    def inert_title_and_cold_worker(self):
        self.ensure_abc_order()
        title = '<img src=x onerror="globalThis.mruInjected=true">'
        self.send_message({"type": "TEST_UPDATE_TAB", "logicalId": self.logical_ids["A"], "title": title})
        self.ensure_recent_open()
        row = self.sidebar.locator("#recent-tabs-container [data-key='tab:" + self.logical_ids["A"] + "'] .tab-title")
        expect(row).to_have_text(title)
        assert row.locator("img").count() == 0, "Logical title markup was parsed as HTML"
        assert self.sidebar.evaluate("globalThis.mruInjected === undefined")
        self.send_message({"type": "TEST_UPDATE_TAB", "logicalId": self.logical_ids["A"], "title": "PR40 active tab A"})
        self.ensure_abc_order()
        self.cold_worker_mru()
        self.evidence["flows"].append({"name": "inert-title-and-cold-worker-restart", "status": "pass"})

    def cold_worker_mru(self):
        cdp = self.context.new_cdp_session(self.fixture)
        versions = {}
        cdp.on("ServiceWorker.workerVersionUpdated", lambda event: versions.update({version["versionId"]: version for version in event["versions"]}))
        try:
            cdp.send("ServiceWorker.enable")
            version = self.wait_until(lambda: next((value for value in versions.values() if value["scriptURL"] == self.worker.url and value["runningStatus"] == "running"), None), "running extension service worker")
            cdp.send("ServiceWorker.stopWorker", {"versionId": version["versionId"]})
            self.wait_until(lambda: versions[version["versionId"]]["runningStatus"] == "stopped", "extension worker to finish stopping")
            result = self.send_message({"type": "MRU_QUERY", "sourceWindowId": self.window_id, "allSessions": True, "limit": 100})
            assert "error" not in result, result
            retained = {item.get("logicalId") for item in result["items"]}
            assert {self.logical_ids[name] for name in "ACD"} <= retained, (retained, self.logical_ids)
            self.wait_until(lambda: (self.context.service_workers or [None])[0] is not None, "service worker restarted")
            self.worker = self.context.service_workers[0]
        finally:
            cdp.detach()

    def prepare_restart_assertions(self):
        self.restart_logical_ids = {name: self.logical_ids[name] for name in "ABCDE"}
        self.restart_source_window = self.window_id

    def run(self):
        self.gesture_transport()
        self.hotkeys()
        self.sidebar_mru_ui()
        self.transient_popup()
        if self.test_native_hotkeys:
            self.native_hotkeys()
        else:
            self.evidence["native_shortcuts"] = {"status": "not tested", "reason": "Guarded native runs stopped before any keystroke: use --native-hotkeys only with the QA window foreground-accessible."}
        self.saved_session_and_concurrent_window()
        self.row_controls_and_recovery()
        self.external_canonical_changes()
        self.benchmark_large_history()
        self.inert_title_and_cold_worker()
        self.prepare_restart_assertions()
        self.assert_zero_bookmark_calls("end of full flow")
        self.sidebar.screenshot(path=str(self.artifacts / "recent-sidebar.png"))


def prepare_extension_copy(repo_root, artifacts):
    extension = artifacts / "extension"
    shutil.copytree(repo_root / "src", extension)
    shutil.copy2(repo_root / "test" / "mru" / "browser-background-harness.js", extension / "_mru_test_background.js")
    manifest_path = extension / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["background"]["service_worker"] = "_mru_test_background.js"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return extension


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--native-hotkeys", action="store_true", help="Opt in to guarded Windows accelerator input; requires the isolated QA window to be available for foreground focus")
    parser.add_argument("--scenario", choices=("full", "hotkeys", "transient", "sidebar", "tab-rows", "recovery", "tab-controls", "benchmark", "options-theme"), default="full")
    parser.add_argument("--executable", type=Path, help="Reuse an installed full Chromium instead of downloading the revision expected by Python Playwright")
    args = parser.parse_args()
    artifacts = Path(tempfile.mkdtemp(prefix="mru-qa-", dir=args.artifacts_dir))
    repo_root = Path(__file__).resolve().parents[1]
    extension = prepare_extension_copy(repo_root, artifacts)
    profile = ChromiumProfile(prefix="profile-", dir=str(artifacts))
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    Thread(target=server.serve_forever, daemon=True).start()
    check = None
    print(f"MRU evidence retained: {artifacts}", flush=True)
    context = None
    try:
        with sync_playwright() as playwright:
            launch = dict(channel="chromium", executable_path=str(args.executable) if args.executable else None, headless=args.headless,
                viewport={"width": 1100, "height": 800}, ignore_default_args=["--disable-extensions"],
                args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"])
            context = playwright.chromium.launch_persistent_context(profile.name, **launch)
            context.set_default_timeout(15000)
            check = MruCheck(context, artifacts)
            check.test_native_hotkeys = args.native_hotkeys
            check.evidence.update(extension_path=str(extension), isolated_profile=str(profile.name), chromium=context.browser.version, headless=args.headless)
            check.prepare(f"http://127.0.0.1:{server.server_port}/fixture", names="ABC")
            if args.scenario != "full":
                {"hotkeys": check.hotkeys, "options-theme": check.hotkeys, "transient": check.transient_popup,
                 "sidebar": check.sidebar_mru_ui, "tab-rows": check.sidebar_mru_ui,
                 "recovery": check.row_controls_and_recovery, "tab-controls": check.row_controls_and_recovery,
                 "benchmark": check.benchmark_large_history}[args.scenario]()
                assert not check.evidence["page_errors"], check.evidence["page_errors"]
                print(f"MRU browser scenario passed: {args.scenario}", flush=True)
                return
            check.run()
            assert not check.evidence["page_errors"], check.evidence["page_errors"]
            saved = check.evidence
            # Reopen only the fresh profile created by THIS run: a real browser process restart against persistent IndexedDB.
            context.close()
            context = playwright.chromium.launch_persistent_context(profile.name, **launch)
            context.set_default_timeout(15000)
            restarted = ActiveTabReloadCheck(context, artifacts)
            restarted.worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            restarted.fixture = next(page for page in context.pages if not page.url.startswith("chrome-extension://"))
            extension_id = urlparse(restarted.worker.url).netloc
            restarted.sidebar_url = f"chrome-extension://{extension_id}/sidebar.html"
            restarted.open_sidebar()
            restarted.wait_until(lambda: restarted.worker.evaluate("() => true"), "restarted worker responsive")
            restarted_state = restarted.send_message({"type": "TEST_STATE"})
            assert "error" not in restarted_state, restarted_state
            restarted_tabs = restarted.send_message({"type": "TEST_LIVE_TABS"})
            windows_by_id = {window["id"]: window for window in restarted_tabs["windows"]}
            # A real browser process restart creates fresh native window IDs; bind the replacement source window to the persisted source session as workspace restoration would.
            source_windows = [window_id for window_id, window in windows_by_id.items() if window["type"] == "normal"]
            assert source_windows, f"No restarted normal window available: {restarted_tabs}"
            window_id = source_windows[0]
            bound = restarted.send_message({"type": "TEST_BIND", "windowId": window_id, "sessionId": check.session_ids["source"]})
            assert "error" not in bound, bound
            result = restarted.send_message({"type": "MRU_QUERY", "sourceWindowId": window_id, "allSessions": True, "limit": 100})
            assert "error" not in result, result
            retained = {item.get("logicalId") for item in result["items"]}
            expected = set(check.restart_logical_ids.values())
            assert {check.restart_logical_ids[name] for name in "ACD"} <= retained, (expected, retained)
            restarted.sidebar.locator("#recent-tabs-btn").click()
            restarted.sidebar.get_by_label("Recent tab scope").select_option("all")
            visible_id = next(check.restart_logical_ids[name] for name in ("A", "C", "D") if check.restart_logical_ids[name] != result["context"].get("currentLogicalId"))
            expect(restarted.sidebar.locator("[data-key='tab:" + visible_id + "']")).to_be_visible()
            check.evidence["flows"].append({"name": "browser-process-restart-retains-logical-identities-and-visits", "status": "pass"})
            check.evidence["page_errors"].extend(restarted.evidence["page_errors"])
            check.evidence["worker_console"].extend(restarted.evidence["worker_console"])
            assert not check.evidence["page_errors"], check.evidence["page_errors"]
            errors = [entry for entry in check.evidence["worker_console"] if entry["type"] == "error"]
            assert not errors, errors
            print("MRU browser checks passed", flush=True)
    finally:
        if check:
            (artifacts / "evidence.json").write_text(json.dumps(check.evidence, indent=2), encoding="utf-8")
        if context:
            try:
                context.close()
            except Exception:
                pass
        try:
            profile.cleanup()
        except OSError:
            pass
        server.shutdown()


if __name__ == "__main__":
    main()

"""Exercise the shipped session selector against real tabs and bookmarks in disposable Chromium."""

import argparse
import tempfile
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

from verify_active_tab_reload import ActiveTabReloadCheck, FixtureHandler


def verify(context, artifacts, first_url):
    check = ActiveTabReloadCheck(context, artifacts)
    check.worker = (context.service_workers or [None])[0] or context.wait_for_event("serviceworker")
    extension_id = urlparse(check.worker.url).netloc
    check.sidebar_url = f"chrome-extension://{extension_id}/sidebar.html"
    second_url = first_url + "?inactive"
    check.sidebar = check.fixture = context.pages[0]
    check.window_id = check.worker.evaluate("async url => (await chrome.windows.create({url})).id", first_url)
    check.sidebar.on("pageerror", lambda error: check.evidence["page_errors"].append(str(error)))
    # Playwright cannot click Chrome's native side-panel surface. Run the shipped sidebar
    # document in a tab outside the target window; only its owning-window lookup is substituted.
    check.sidebar.add_init_script(f"""
        if (location.href === {check.sidebar_url!r}) {{
            chrome.windows.getCurrent = () => chrome.windows.get({check.window_id});
        }}
    """)
    check.sidebar.goto(check.sidebar_url)
    observer = check.sidebar.evaluate("() => chrome.tabs.getCurrent()")
    assert observer["windowId"] != check.window_id, "The sidebar stand-in must not be an unload target"

    def tabs():
        return check.worker.evaluate("windowId => chrome.tabs.query({windowId})", check.window_id)

    def saved(session_id):
        return check.worker.evaluate("id => chrome.bookmarks.getChildren(id)", session_id)

    source = check.session()["sessionId"]
    check.worker.evaluate("([windowId, url]) => chrome.tabs.create({windowId, url})", [check.window_id, second_url])
    try:
        check.wait_until(lambda: {(node.get("url"), node["title"]) for node in saved(source)} ==
                         {(first_url, "PR40 active tab"), (second_url, "PR40 inactive tab")}, "both source tabs to be saved")
    except AssertionError as error:
        raise AssertionError(f"{error}; tabs={tabs()}; saved={saved(source)}") from error
    original_ids = [tab["id"] for tab in tabs()]
    check.worker.evaluate("""async tabIds => {
        const groupId = await chrome.tabs.group({tabIds});
        await chrome.tabGroups.update(groupId, {title: 'Source group', color: 'blue'});
    }""", original_ids)

    def saved_tree():
        # Keep exact identities, nesting and order, without comparing the source session folder's own runtime suffix.
        def stable(node):
            return node["id"], node["title"], node.get("url"), [stable(child) for child in node.get("children", [])]

        return [stable(child) for child in check.worker.evaluate(
            "async id => (await chrome.bookmarks.getSubTree(id))[0].children", source)]

    check.wait_until(lambda: (tree := saved_tree()) and len(tree) == 1 and "Source group" in tree[0][1] and len(tree[0][3]) == 2,
                     "both logical tabs to join the saved group")
    original = saved_tree()
    selector = check.sidebar.locator("#session-selector")
    expect(selector).to_have_value(source)
    button = check.sidebar.get_by_role("button", name="New empty session")
    expect(button).to_be_visible(timeout=3000)
    assert button.evaluate("button => button.previousElementSibling.id") == "rename-session-btn"
    initial_choices = selector.locator("option").count()

    button.click()
    dialog = check.sidebar.get_by_role("dialog", name="Start a new empty session?")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("2 browser tabs")
    check.sidebar.screenshot(path=artifacts / "confirmation.png")
    dialog.get_by_role("button", name="Cancel").click()
    expect(dialog).to_be_hidden()
    expect(selector).to_have_value(source)
    assert selector.locator("option").count() == initial_choices
    assert [tab["id"] for tab in tabs()] == original_ids and saved_tree() == original

    button.click()
    dialog.get_by_role("button", name="Create session").click()
    fresh = check.wait_until(lambda: (session := check.session())["sessionId"] != source and session, "new session to bind")
    expect(selector).to_have_value(fresh["sessionId"])
    assert fresh["logicalTabs"] == [] and saved(fresh["sessionId"]) == []
    assert len(tabs()) == 1 and tabs()[0]["id"] not in original_ids
    assert saved_tree() == original
    assert check.worker.evaluate("id => chrome.tabs.get(id)", observer["id"])["url"] == check.sidebar_url

    button.click()
    newest = check.wait_until(lambda: (session := check.session())["sessionId"] != fresh["sessionId"] and session,
                              "one placeholder to switch without confirmation")
    expect(dialog).to_be_hidden()
    expect(selector).to_have_value(newest["sessionId"])
    assert newest["logicalTabs"] == [] and len(tabs()) == 1

    check.worker.evaluate("([windowId, url]) => chrome.tabs.create({windowId, url})", [check.window_id, first_url])
    check.wait_until(lambda: [tab["url"] for tab in tabs()] == [first_url], "the first new tab to replace the placeholder")
    check.wait_until(lambda: [tab.get("url") for tab in saved(newest["sessionId"])] == [first_url], "the first new tab to become logical")

    button.click()
    single = check.wait_until(lambda: (session := check.session())["sessionId"] != newest["sessionId"] and session,
                              "a single browsing tab to switch without confirmation")
    expect(dialog).to_be_hidden()
    expect(selector).to_have_value(single["sessionId"])
    assert single["logicalTabs"] == [] and len(tabs()) == 1
    assert [node["url"] for node in saved(newest["sessionId"])] == [first_url]
    assert not check.evidence["page_errors"], check.evidence["page_errors"]
    assert not [msg for msg in check.evidence["worker_console"] if msg["type"] == "error"], check.evidence["worker_console"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--executable", type=Path)
    parser.add_argument("--headless", action="store_true")
    args = parser.parse_args()
    artifacts = Path(tempfile.mkdtemp(prefix="new-empty-session-", dir=args.artifacts_dir))
    extension = Path(__file__).resolve().parents[1] / "src"
    print(f"Disposable profile and screenshot: {artifacts}", flush=True)
    with ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler) as server, sync_playwright() as playwright:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            context = playwright.chromium.launch_persistent_context(
                artifacts / "profile", channel="chromium", headless=args.headless,
                executable_path=args.executable, ignore_default_args=["--disable-extensions"],
                viewport={"width": 320, "height": 600},
                args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            )
            try:
                verify(context, artifacts, f"http://127.0.0.1:{server.server_port}/fixture")
            finally:
                context.close()
        finally:
            server.shutdown()
    print("New-session Chromium checks passed")


if __name__ == "__main__":
    main()

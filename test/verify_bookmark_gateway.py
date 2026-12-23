"""Verify BookmarkGateway directly against real chrome.bookmarks in an isolated unpacked extension copy and disposable profile."""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


class BookmarkGatewayVerification:
    """Drive the isolated extension page through the real gateway checks and retain serializable evidence."""

    def __init__(self, context, artifacts, extension, profile, executable):
        self.context = context
        self.artifacts = artifacts
        self.extension = extension
        self.profile = profile
        self.executable = executable
        self.evidence = {
            "extension_path": str(extension),
            "isolated_profile": str(profile),
            "executable": executable or "Playwright bundled Chromium",
            "script_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        }
        self.page = None
        self.result = None

    def open_test_page(self):
        worker = self.context.service_workers[0] if self.context.service_workers else self.context.wait_for_event("serviceworker")
        extension_id = urlparse(worker.url).netloc
        self.evidence["extension_id"] = extension_id
        self.evidence["chromium"] = self.context.browser.version
        self.page = self.context.new_page()
        self.page.goto(f"chrome-extension://{extension_id}/bookmark-gateway-test.html")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.page.evaluate("() => window.gatewayTestReady === true"):
                break
            time.sleep(0.025)
        else:
            raise RuntimeError("Timed out waiting for BookmarkGateway test page module")
        page_error = self.page.evaluate("() => window.gatewayTestError || null")
        if page_error:
            raise RuntimeError(f"BookmarkGateway test page failed to load: {page_error}")

    def run(self):
        self.open_test_page()
        self.result = self.page.evaluate(TEST_SCRIPT)
        self.evidence.update(self.result)
        (self.artifacts / "evidence.json").write_text(json.dumps(self.evidence, indent=2), encoding="utf-8")
        print(f"Extension: {self.extension}", flush=True)
        print(f"Isolated profile: {self.profile}", flush=True)
        print(f"Chromium: {self.evidence['chromium']} ({self.evidence['executable']})", flush=True)
        print(f"Gateway browser checks passed: {self.result['passed']}/{self.result['total']}", flush=True)
        for scenario in self.result.get("scenarios", []):
            print(f"PASS {scenario['name']}: {scenario['checks']} checks", flush=True)


# The test page and module are injected only into the disposable extension copy, never into the repository's src folder or manifest; MV3 CSP forbids inline module scripts, so the loader is an external self-hosted file.
TEST_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>BookmarkGateway verification</title></head>
<body>
<script type="module" src="./bookmark-gateway-test.js"></script>
</body>
</html>
"""

TEST_MODULE = """try {
    const module = await import('./core/bookmark-gateway.js');
    window.gatewayTest = { BookmarkGateway: module.BookmarkGateway, BookmarkGatewayError: module.BookmarkGatewayError, computeBookmarkMoveIndex: module.computeBookmarkMoveIndex };
    window.gatewayTestReady = true;
} catch (error) {
    window.gatewayTestError = String(error && error.stack || error);
    window.gatewayTestReady = true;
}
"""

# All real-browser checks run in the extension page so BookmarkGateway talks directly to chrome.bookmarks in Chromium 153.
TEST_SCRIPT = r"""
async () => {
    const { BookmarkGateway, BookmarkGatewayError, computeBookmarkMoveIndex } = window.gatewayTest;
    const checks = [];
    const scenarios = [];
    const evidence = {};
    const scenario = (name, fn) => {
        const start = checks.length;
        return (async () => {
            await fn();
            scenarios.push({ name, checks: checks.length - start });
        })();
    };
    const check = (name, condition, detail) => {
        if (!condition) throw new Error(`CHECK FAILED: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
        checks.push(name);
    };
    const assertRejectsWithContext = async (name, operation, idToken, invoke, messagePattern) => {
        let caught = null;
        try { await invoke(); } catch (error) { caught = error; }
        check(`${name}: rejects`, caught !== null);
        check(`${name}: BookmarkGatewayError context`, caught instanceof BookmarkGatewayError && caught.name === 'BookmarkGatewayError' && caught.operation === operation);
        check(`${name}: message includes operation and id`, typeof caught?.message === 'string' && caught.message.includes(operation) && (!idToken || caught.message.includes(idToken)) && (!messagePattern || messagePattern.test(caught.message)), caught?.message);
        check(`${name}: original Chrome error preserved as cause`, caught?.cause instanceof Error);
        return caught;
    };
    const gateway = new BookmarkGateway({ chrome });
    let rootId = null;
    let unsubscribers = [];
    try {
        const root = await gateway.create({ parentId: '1', title: `Lane2 gateway test ${Date.now()}` });
        rootId = root.id;
        const tabs = [];
        for (const [name, slug] of [['A', 'a'], ['B', 'b'], ['C', 'c'], ['D', 'd']]) {
            tabs.push(await gateway.create({ parentId: root.id, title: name, url: `https://lane2-${slug}.example/page` }));
        }
        const [tabA, tabB, tabC, tabD] = tabs;
        const childIds = async parentId => (await gateway.getChildren(parentId)).map(node => node.id);
        const childTitles = async parentId => (await gateway.getChildren(parentId)).map(node => node.title);

        await scenario('create-read-snapshots', async () => {
            check('create root returns generated string bookmark id', typeof root.id === 'string' && root.id.length > 0);
            check('create returns frozen plain folder snapshot without url', Object.isFrozen(root) && root.url === undefined && root.title.startsWith('Lane2 gateway test'));
            check('created tab snapshots carry ids, urls and parents', tabs.every(tab => typeof tab.id === 'string' && tab.id.length > 0 && typeof tab.url === 'string' && tab.parentId === root.id && Object.isFrozen(tab)));
            check('generated bookmark ids are unique strings', new Set([root.id, ...tabs.map(tab => tab.id)]).size === 5 && [root, ...tabs].every(node => typeof node.id === 'string'));
            check('get returns one frozen node snapshot', (await gateway.get(tabA.id)).title === 'A' && (await gateway.get(tabA.id)).url === 'https://lane2-a.example/page' && Object.isFrozen(await gateway.get(tabA.id)));
            const listed = await gateway.get([tabD.id, tabB.id]);
            check('get(idList) returns ordered frozen snapshots', listed.map(node => node.title).join('') === 'DB' && Object.isFrozen(listed) && Object.isFrozen(listed[0]));
            const children = await gateway.getChildren(root.id);
            check('getChildren returns bookmark order with numeric indices', children.map(node => node.title).join('') === 'ABCD' && children.every((node, index) => node.index === index) && Object.isFrozen(children) && Object.isFrozen(children[0]));
            const mutationAccepted = Reflect.set(children[0], 'title', 'forged');
            check('frozen snapshots reject mutation and browser state is unchanged', mutationAccepted === false && children[0].title === 'A' && (await gateway.get(tabA.id)).title === 'A');
        });

        await scenario('error-context-and-pre-removal-helper', async () => {
            const missingId = '999999999';
            const missingParentId = '999999998';
            await assertRejectsWithContext('get missing id', 'get', missingId, () => gateway.get(missingId), /Can't find bookmark/);
            await assertRejectsWithContext('getChildren missing id', 'getChildren', missingParentId, () => gateway.getChildren(missingParentId), /Can't find bookmark/);
            await assertRejectsWithContext('create missing parent', 'create', missingParentId, () => gateway.create({ parentId: missingParentId, title: 'Nope', url: 'https://nope.example/' }), /Can't find/);
            await assertRejectsWithContext('update missing id', 'update', missingId, () => gateway.update(missingId, { title: 'Nope' }), /Can't find/);
            await assertRejectsWithContext('move missing id', 'move', missingId, () => gateway.move(missingId, { parentId: root.id, index: 0 }), /Can't find/);
            await assertRejectsWithContext('remove missing id', 'remove', missingId, () => gateway.remove(missingId), /Can't find/);
            await assertRejectsWithContext('update folder url rejected', 'update', root.id, () => gateway.update(root.id, { url: 'https://not-a-folder.example/' }), /folder/);
            const common = { currentParentId: 'p', currentIndex: 1, destinationParentId: 'p' };
            check('helper forward same-parent subtracts one', computeBookmarkMoveIndex({ ...common, requestedIndex: 4 }) === 3);
            check('helper backward same-parent keeps requested index', computeBookmarkMoveIndex({ ...common, currentIndex: 3, requestedIndex: 1 }) === 1);
            check('helper cross-parent keeps requested index', computeBookmarkMoveIndex({ currentParentId: 'p', currentIndex: 3, destinationParentId: 'q', requestedIndex: 1 }) === 1);
            check('helper same position keeps index', computeBookmarkMoveIndex({ ...common, currentIndex: 1, requestedIndex: 1 }) === 1);
            check('helper clamps boundary with destinationLength', computeBookmarkMoveIndex({ ...common, currentIndex: 1, requestedIndex: 99, destinationLength: 4 }) === 3);
        });

        // Reusable real-Chromium move checker: expected order is computed from the pre-removal formula, then compared with chrome.bookmarks after gateway.move.
        const verifyMove = async (label, movingId, destinationParentId, requestedIndex) => {
            const before = await gateway.get(movingId);
            const oldParentId = before.parentId;
            const oldIndex = before.index;
            const oldParentChildren = await gateway.getChildren(oldParentId);
            const destinationChildrenBefore = oldParentId === destinationParentId ? oldParentChildren : await gateway.getChildren(destinationParentId);
            const destinationLength = destinationChildrenBefore.length;
            const clampedRequested = Math.min(requestedIndex, destinationLength);
            const resultIndex = computeBookmarkMoveIndex({
                currentParentId: oldParentId,
                currentIndex: oldIndex,
                destinationParentId,
                requestedIndex: clampedRequested,
                destinationLength
            });
            let expectedDestinationIds;
            if (oldParentId === destinationParentId) {
                expectedDestinationIds = destinationChildrenBefore.map(node => node.id).filter(id => id !== movingId);
                expectedDestinationIds.splice(resultIndex, 0, movingId);
            } else {
                expectedDestinationIds = destinationChildrenBefore.map(node => node.id);
                expectedDestinationIds.splice(clampedRequested, 0, movingId);
            }
            const moved = await gateway.move(movingId, { parentId: destinationParentId, index: clampedRequested });
            const actualDestinationIds = await childIds(destinationParentId);
            check(`${label}: move returns same id`, moved.id === movingId);
            check(`${label}: move returns pre-removal result index`, moved.index === resultIndex, { movedIndex: moved.index, resultIndex, oldIndex, requestedIndex: clampedRequested });
            check(`${label}: real Chrome order matches pre-removal expectation`, JSON.stringify(actualDestinationIds) === JSON.stringify(expectedDestinationIds), { actualDestinationIds, expectedDestinationIds });
            if (oldParentId !== destinationParentId) {
                const oldParentAfter = await childIds(oldParentId);
                check(`${label}: source parent lost moved bookmark`, !oldParentAfter.includes(movingId));
            }
        };

        await scenario('real-chromium-moves-forward-backward-cross-boundary', async () => {
            // Start ABCD. Forward move A (0) requested index 2 -> Chromium pre-removal final index 1 (BACD).
            await verifyMove('forward same-parent A->2', tabA.id, root.id, 2);
            check('forward order is BACD', (await childTitles(root.id)).join('') === 'BACD');
            // Forward move A (now 1) requested index 3 -> final index 2 (BCAD).
            await verifyMove('forward same-parent A->3', tabA.id, root.id, 3);
            check('second forward order is BCAD', (await childTitles(root.id)).join('') === 'BCAD');
            // Backward move D (3) requested index 1 -> ADBC? Current B C A D; removing D -> B C A; insert 1 -> B D C A.
            await verifyMove('backward same-parent D->1', tabD.id, root.id, 1);
            // Backward move D (now 1) requested index 0 -> DBCA.
            await verifyMove('backward same-parent D->0', tabD.id, root.id, 0);
            // Same-position moves requestedIndex === currentIndex and requestedIndex === currentIndex + 1 (pre-removal no-op) keep order.
            const beforeNoop = await childTitles(root.id);
            await verifyMove('same-position requested equals current', tabB.id, root.id, 1);
            await verifyMove('same-position pre-removal index after self', tabB.id, root.id, 2);
            check('same-position moves preserve order', (await childTitles(root.id)).join('') === beforeNoop.join(''));
            // Boundary: move first item to requestedIndex === children.length appends it.
            await verifyMove('same-parent append boundary', (await gateway.getChildren(root.id))[0].id, root.id, (await gateway.getChildren(root.id)).length);
            // Out-of-range boundary is rejected by real Chrome and wrapped with context; order is untouched.
            const beforeRejected = await childIds(root.id);
            await assertRejectsWithContext('move out-of-range boundary', 'move', tabA.id, () => gateway.move(tabA.id, { parentId: root.id, index: beforeRejected.length + 5 }), /Index out of bounds/i);
            check('rejected out-of-range move leaves order unchanged', JSON.stringify(await childIds(root.id)) === JSON.stringify(beforeRejected));

            // Cross-parent moves: create two folders and verify forward/backward/append boundary without same-parent adjustment.
            const p1 = await gateway.create({ parentId: root.id, title: 'Cross parent 1' });
            const p2 = await gateway.create({ parentId: root.id, title: 'Cross parent 2' });
            const x = await gateway.create({ parentId: p1.id, title: 'X', url: 'https://cross-x.example/' });
            const y = await gateway.create({ parentId: p2.id, title: 'Y', url: 'https://cross-y.example/' });
            const z = await gateway.create({ parentId: p2.id, title: 'Z', url: 'https://cross-z.example/' });
            await verifyMove('cross-parent insert middle', x.id, p2.id, 1);
            check('cross-parent middle order is YXZ', (await childTitles(p2.id)).join('') === 'YXZ');
            await verifyMove('cross-parent insert start', x.id, p2.id, 0);
            check('cross-parent start order is XYZ', (await childTitles(p2.id)).join('') === 'XYZ');
            await verifyMove('cross-parent append boundary', x.id, p2.id, 3);
            check('cross-parent append order is YZX', (await childTitles(p2.id)).join('') === 'YZX');
            await verifyMove('cross-parent back to source', x.id, p1.id, 0);
            check('cross-parent source order restored', (await childTitles(p1.id)).join('') === 'X');
            // Genuine non-empty cross-parent append: create W in a different parent (p1) while destination p2 already holds Y and Z, then append at the pre-removal p2 child count.
            const w = await gateway.create({ parentId: p1.id, title: 'W', url: 'https://cross-w.example/' });
            const p2BeforeAppend = await gateway.getChildren(p2.id);
            check('cross-parent append setup uses distinct non-empty destination', w.parentId === p1.id && p2.id !== p1.id && p2BeforeAppend.length === 2 && p2BeforeAppend.map(node => node.title).join('') === 'YZ');
            await verifyMove('cross-parent append from different parent to non-empty destination', w.id, p2.id, p2BeforeAppend.length);
            const wAfterAppend = await gateway.get(w.id);
            const p2AfterAppend = await gateway.getChildren(p2.id);
            check('cross-parent append final parent is p2 and moved item is last', wAfterAppend.parentId === p2.id && wAfterAppend.index === p2BeforeAppend.length && p2AfterAppend.length === p2BeforeAppend.length + 1 && p2AfterAppend[p2AfterAppend.length - 1].id === w.id);
            check('cross-parent append preserves existing non-empty p2 children ahead of moved item', p2AfterAppend.slice(0, -1).every((node, index) => node.id === p2BeforeAppend[index].id) && (await childTitles(p2.id)).join('') === 'YZW');
            evidence.crossParentIds = { p1: p1.id, p2: p2.id };
        });

        await scenario('update-in-place-preserves-bookmark-id', async () => {
            const targetBefore = await gateway.get(tabA.id);
            const siblingsBefore = await childIds(root.id);
            const updated = await gateway.update(tabA.id, { title: 'A updated', url: 'https://lane2-a-updated.example/page' });
            check('update returns same bookmark id', updated.id === tabA.id && updated.title === 'A updated' && updated.url === 'https://lane2-a-updated.example/page');
            const targetAfter = await gateway.get(tabA.id);
            const siblingsAfter = await childIds(root.id);
            check('update preserves position and sibling bookmark ids', JSON.stringify(siblingsAfter) === JSON.stringify(siblingsBefore) && targetAfter.index === targetBefore.index);
            check('browser bookmark reflects updated title and url in place', targetAfter.id === tabA.id && targetAfter.title === 'A updated' && targetAfter.url === 'https://lane2-a-updated.example/page');
            const titleOnly = await gateway.update(tabA.id, { title: 'A title only' });
            check('title-only update preserves id and url', titleOnly.id === tabA.id && titleOnly.title === 'A title only' && titleOnly.url === 'https://lane2-a-updated.example/page');
        });

        await scenario('real-chrome-bookmark-events', async () => {
            const eventLog = { created: [], changed: [], moved: [], removed: [] };
            unsubscribers = [
                gateway.onCreated((id, bookmark) => eventLog.created.push({ id, bookmark: structuredClone(bookmark) })),
                gateway.onChanged((id, changeInfo) => eventLog.changed.push({ id, changeInfo: structuredClone(changeInfo) })),
                gateway.onMoved((id, moveInfo) => eventLog.moved.push({ id, moveInfo: structuredClone(moveInfo) })),
                gateway.onRemoved((id, removeInfo) => eventLog.removed.push({ id, removeInfo: structuredClone(removeInfo) }))
            ];
            const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
            const waitFor = async (predicate, label) => {
                const deadline = performance.now() + 6000;
                while (performance.now() < deadline) {
                    const value = predicate();
                    if (value) return value;
                    await sleep(25);
                }
                throw new Error(`Timed out waiting for real Chrome event: ${label}`);
            };
            const eventFolder = await gateway.create({ parentId: root.id, title: 'Events folder' });
            const eventTab = await gateway.create({ parentId: eventFolder.id, title: 'Event target', url: 'https://event.example/one' });
            await gateway.create({ parentId: eventFolder.id, title: 'Event peer 1', url: 'https://event.example/peer1' });
            await gateway.create({ parentId: eventFolder.id, title: 'Event peer 2', url: 'https://event.example/peer2' });
            const createdEvent = await waitFor(() => eventLog.created.find(event => event.id === eventTab.id), 'onCreated');
            check('real onCreated event provides id and bookmark fields', createdEvent.id === eventTab.id && createdEvent.bookmark.id === eventTab.id && createdEvent.bookmark.title === 'Event target' && createdEvent.bookmark.url === 'https://event.example/one' && createdEvent.bookmark.parentId === eventFolder.id && Number.isInteger(createdEvent.bookmark.index));
            await gateway.update(eventTab.id, { title: 'Event target renamed' });
            const titleChange = await waitFor(() => eventLog.changed.find(event => event.id === eventTab.id && event.changeInfo.title === 'Event target renamed'), 'onChanged title');
            check('real onChanged event provides id and title changeInfo', titleChange.id === eventTab.id && titleChange.changeInfo.title === 'Event target renamed');
            await gateway.update(eventTab.id, { url: 'https://event.example/two' });
            const urlChange = await waitFor(() => eventLog.changed.find(event => event.id === eventTab.id && event.changeInfo.url === 'https://event.example/two'), 'onChanged url');
            check('real onChanged event provides id and url changeInfo', urlChange.id === eventTab.id && urlChange.changeInfo.url === 'https://event.example/two');
            // Event folder children: target(0), peer1(1), peer2(2). Move target to pre-removal index 3 -> final index 2 (peer1, peer2, target).
            await gateway.move(eventTab.id, { parentId: eventFolder.id, index: 3 });
            const movedEvent = await waitFor(() => eventLog.moved.find(event => event.id === eventTab.id), 'onMoved');
            const movedNode = await gateway.get(eventTab.id);
            check('real onMoved event provides new and old placement fields', movedEvent.id === eventTab.id && movedEvent.moveInfo.parentId === eventFolder.id && movedEvent.moveInfo.oldParentId === eventFolder.id && movedEvent.moveInfo.oldIndex === 0 && movedEvent.moveInfo.index === 2 && movedEvent.moveInfo.index === movedNode.index);
            await gateway.remove(eventTab.id);
            const removedEvent = await waitFor(() => eventLog.removed.find(event => event.id === eventTab.id), 'onRemoved');
            check('real onRemoved event provides parent, index and removed node fields', removedEvent.id === eventTab.id && removedEvent.removeInfo.parentId === eventFolder.id && removedEvent.removeInfo.index === 2 && removedEvent.removeInfo.node.id === eventTab.id && removedEvent.removeInfo.node.title === 'Event target renamed');
            evidence.eventCounts = { created: eventLog.created.filter(event => event.id === eventTab.id).length, changed: eventLog.changed.filter(event => event.id === eventTab.id).length, moved: eventLog.moved.filter(event => event.id === eventTab.id).length, removed: eventLog.removed.filter(event => event.id === eventTab.id).length };
        });

        await scenario('getSubTree-only-explicitly-invoked', async () => {
            const callCounts = {};
            const realBookmarks = chrome.bookmarks;
            const wrappedBookmarks = new Proxy(realBookmarks, {
                get(target, property) {
                    const value = Reflect.get(target, property, target);
                    if (typeof value !== 'function') return value;
                    return (...args) => {
                        callCounts[property] = (callCounts[property] || 0) + 1;
                        return value.apply(target, args);
                    };
                }
            });
            const spyGateway = new BookmarkGateway({ chrome: { bookmarks: wrappedBookmarks } });
            const spyRoot = await spyGateway.create({ parentId: root.id, title: 'Spy scratch', url: 'https://spy.example/root' });
            const spyChild = await spyGateway.create({ parentId: root.id, title: 'Spy child', url: 'https://spy.example/child' });
            await spyGateway.get(spyRoot.id);
            await spyGateway.get([spyRoot.id, spyChild.id]);
            await spyGateway.getChildren(root.id);
            await spyGateway.update(spyRoot.id, { title: 'Spy scratch updated' });
            await spyGateway.move(spyRoot.id, { parentId: root.id, index: 0 });
            await spyGateway.remove(spyChild.id);
            check('gateway move/update/read/create/remove helpers never call chrome.bookmarks.getSubTree', (callCounts.getSubTree || 0) === 0, callCounts);
            check('spy gateway recorded ordinary API calls', (callCounts.create || 0) >= 2 && (callCounts.update || 0) >= 1 && (callCounts.move || 0) >= 1 && (callCounts.remove || 0) >= 1 && (callCounts.get || 0) >= 2 && (callCounts.getChildren || 0) >= 1, callCounts);
            const subtree = await spyGateway.getSubTree(root.id);
            check('explicit getSubTree invokes chrome.bookmarks.getSubTree exactly once', callCounts.getSubTree === 1);
            check('explicit getSubTree returns frozen nested snapshot', subtree.id === root.id && Array.isArray(subtree.children) && Object.isFrozen(subtree) && Object.isFrozen(subtree.children));
            evidence.spyCallCounts = callCounts;
        });

        await scenario('delete-cleanup', async () => {
            // Non-empty folder deletion is refused by real Chrome and surfaced with gateway context.
            await assertRejectsWithContext('remove non-empty folder', 'remove', root.id, () => gateway.remove(root.id), /non-empty folder/i);
            check('non-empty folder survived rejected removal', (await gateway.get(root.id)).id === root.id);
            const removeTreeWithGateway = async folderId => {
                const children = await gateway.getChildren(folderId);
                for (const child of children) {
                    if (child.url === undefined) await removeTreeWithGateway(child.id);
                    await gateway.remove(child.id);
                }
            };
            await removeTreeWithGateway(root.id);
            const remaining = await gateway.getChildren(root.id);
            check('all temporary test bookmarks and folders were deleted through gateway.remove', remaining.length === 0);
            await gateway.remove(root.id);
            const deletedRootId = root.id;
            rootId = null;
            await assertRejectsWithContext('removed root is gone', 'get', deletedRootId, () => gateway.get(deletedRootId), /Can't find bookmark/);
            check('real chrome.bookmarks getChildren also reports deleted root', await chrome.bookmarks.getChildren(deletedRootId).then(() => false, () => true));
        });

        // Unsubscribe all event listeners before returning.
        for (const unsubscribe of unsubscribers) unsubscribe();
        unsubscribers = [];
        evidence.createdAt = new Date().toISOString();
        return { passed: checks.length, total: checks.length, checks, scenarios, evidence };
    } finally {
        for (const unsubscribe of unsubscribers) {
            try { unsubscribe(); } catch { /* best-effort cleanup */ }
        }
        if (rootId) {
            try { await chrome.bookmarks.removeTree(rootId); } catch { /* profile is disposable; cleanup is best effort */ }
        }
    }
}
"""


def resolve_chromium_executable(explicit):
    """Use an explicit Chromium path when provided, otherwise fall back to the newest installed Playwright revision on Windows."""
    if explicit:
        return str(Path(explicit).resolve())
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            root = Path(local_app_data) / "ms-playwright"
            candidates = []
            for candidate in root.glob("chromium-*/chrome-win64/chrome.exe"):
                try:
                    revision = int(candidate.parents[1].name.split("-")[-1])
                except ValueError:
                    revision = -1
                candidates.append((revision, candidate))
            if candidates:
                candidates.sort()
                return str(candidates[-1][1])
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Existing temporary directory for the disposable extension copy and profile")
    parser.add_argument("--executable", type=Path, default=None, help="Explicit full Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Show the isolated browser window instead of running headless")
    args = parser.parse_args()
    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    if args.artifacts_dir is not None:
        if not args.artifacts_dir.is_dir():
            parser.error("--artifacts-dir must be an existing temporary artifact directory")
        artifacts = Path(tempfile.mkdtemp(prefix="bookmark-gateway-", dir=args.artifacts_dir))
    else:
        artifacts = Path(tempfile.mkdtemp(prefix="bookmark-gateway-", dir=base_temp))
    source_extension = Path(__file__).resolve().parents[1] / "src"
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    shutil.copytree(source_extension, extension)
    (extension / "bookmark-gateway-test.html").write_text(TEST_PAGE, encoding="utf-8")
    (extension / "bookmark-gateway-test.js").write_text(TEST_MODULE, encoding="utf-8")
    executable = resolve_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1100, "height": 800},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(30000)
                verification = BookmarkGatewayVerification(context, artifacts, extension, profile, executable)
                verification.run()
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL BookmarkGateway real Chromium verification: {error}", file=sys.stderr, flush=True)
        raise
    print(f"PASS BookmarkGateway real Chromium verification; evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    main()

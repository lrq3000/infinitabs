const assert = require('node:assert/strict');

// SWITCH_SESSION against the IndexedDB-primary runtime: source live tabs are checkpointed and
// unmounted, their logical records remain saved, the target UUID session is bound, and exactly
// one target logical tab is mounted (or a protected internal bridge survives for an empty target).
// No bookmark folder is read, removed, or recreated.
async function runTest() {
    const {
        listeners,
        startBackgroundForTest,
        createBackgroundStore,
        seedLogicalSession,
        getBookmarkCallCounts
    } = await import('./mock_chrome.js');

    const scenarios = [
        { name: 'two saved URLs', urls: ['https://example.com/first', 'https://example.com/second'] },
        { name: 'saved blank first', urls: ['about:blank', 'https://example.com/after-blank'] },
        { name: 'saved blank later', urls: ['https://example.com/before-blank', 'about:blank'] },
        { name: 'empty session', urls: [] }
    ];
    const store = createBackgroundStore();
    const fixtures = [];
    let nextNativeTabId = 500;
    for (const [index, scenario] of scenarios.entries()) {
        const windowId = index + 1;
        await chrome.windows.create({ id: windowId, focused: index === 0, type: 'normal' });
        const sourceTabId = nextNativeTabId++;
        await chrome.tabs.create({
            id: sourceTabId,
            windowId,
            active: true,
            url: `https://example.com/old/${index}`,
            title: `Old ${index}`
        });
        const source = await seedLogicalSession(store, {
            name: `Source ${index}`,
            windowId,
            lastActiveIndex: 0,
            tabs: [{ title: `Old ${index}`, url: `https://example.com/old/${index}`, liveTabId: sourceTabId, index: 0 }]
        });
        const target = await seedLogicalSession(store, {
            name: scenario.name,
            windowId: null,
            tabs: scenario.urls.map((url, tabIndex) => ({ title: url, url, index: tabIndex }))
        });
        scenario.windowId = windowId;
        scenario.sourceTabId = sourceTabId;
        scenario.sourceSessionId = source.sessionId;
        scenario.sourceLogicalId = source.nodes[0].logicalId;
        scenario.targetSessionId = target.sessionId;
        fixtures.push(scenario);
    }
    // Also seed one session for the blank-target extra window scenario from the legacy suite.
    const extraWindowId = scenarios.length + 1;
    await chrome.windows.create({ id: extraWindowId, focused: false, type: 'normal' });
    const extraSourceTab = nextNativeTabId++;
    await chrome.tabs.create({ id: extraSourceTab, windowId: extraWindowId, active: true, url: 'https://example.com/extra-old', title: 'Extra Old' });
    const extraSource = await seedLogicalSession(store, {
        name: 'Extra Source', windowId: extraWindowId, lastActiveIndex: 0,
        tabs: [{ title: 'Extra Old', url: 'https://example.com/extra-old', liveTabId: extraSourceTab, index: 0 }]
    });
    const extraTarget = await seedLogicalSession(store, {
        name: 'Saved blank target',
        tabs: [{ title: 'First', url: 'https://example.com/unmounted' }, { title: 'Saved blank', url: 'about:blank' }]
    });
    const windowToSession = {};
    for (const scenario of scenarios) windowToSession[scenario.windowId] = scenario.sourceSessionId;
    windowToSession[extraWindowId] = extraSource.sessionId;
    await chrome.storage.local.set({ windowToSession });

    const runtime = await startBackgroundForTest({ store });
    await runtime.init({ isInstallation: true });
    const send = message => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 8000);
        listeners.onMessage(message, {}, response => {
            clearTimeout(timer);
            resolve(structuredClone(response));
        });
    });

    const failures = [];
    for (const scenario of scenarios) {
        try {
            const response = await send({ type: 'SWITCH_SESSION', windowId: scenario.windowId, sessionId: scenario.targetSessionId });
            assert.equal(response.success, true, JSON.stringify(response));
            const meta = await runtime.handleMessage({ type: 'GET_SESSION_META', windowId: scenario.windowId });
            assert.equal(meta.sessionId, scenario.targetSessionId);
            const activeTabs = await chrome.tabs.query({ windowId: scenario.windowId, active: true });
            const allTabs = await chrome.tabs.query({ windowId: scenario.windowId });
            if (scenario.urls.length === 0) {
                assert.equal(allTabs.length, 1, 'Empty session switch preserves one protected internal bridge placeholder');
                const bridgeTabs = allTabs.filter(tab => runtime.mru.isWorkspaceBridgeTab(tab));
                assert.equal(bridgeTabs.length, 1, 'Remaining tab is the workspace bridge');
                assert.equal((await runtime.repository.getLiveLinksForWindow(scenario.windowId)).length, 0, 'Empty target has no live links');
            } else {
                assert.equal(activeTabs.length, 1, 'Exactly one live tab must be active');
                assert.equal(activeTabs[0].url, scenario.urls[0], 'Switch must focus the first saved logical tab');
                const liveLinks = await runtime.repository.getLiveLinksForWindow(scenario.windowId);
                assert.equal(liveLinks.length, 1, 'Target session mounts exactly its candidate logical tab');
                const targetPage = await runtime.repository.getContainerPage(scenario.targetSessionId, { limit: 10 });
                const candidate = targetPage.items[0];
                assert.equal(liveLinks[0].logicalId, candidate.logicalId);
                assert.equal(liveLinks[0].nativeTabId, activeTabs[0].id);
                assert.ok(targetPage.items.every(item => item.url === undefined || typeof item.url === 'string'));
            }
            // Source logical record is retained with its bookmark-free identity unmounted.
            const sourceNode = await runtime.repository.getNode(scenario.sourceLogicalId);
            assert.ok(sourceNode, 'Source logical tab is never deleted by a session switch');
            assert.deepEqual(await runtime.repository.getLiveLinksForLogical(scenario.sourceLogicalId), []);
            assert.equal((await chrome.tabs.query({ windowId: scenario.windowId })).some(tab => tab.id === scenario.sourceTabId), false, 'Source native tab closed');
            // Persisted binding is the UUID session id.
            const stored = await chrome.storage.local.get('windowToSession');
            assert.equal(stored.windowToSession[scenario.windowId], scenario.targetSessionId);
            console.log(`PASS: ${scenario.name}`);
        } catch (error) {
            failures.push(`${scenario.name}: ${error.message}`);
        }
    }
    // Legacy blank-target scenario: target with one URL first, blank later mounts the first tab.
    try {
        const response = await send({ type: 'SWITCH_SESSION', windowId: extraWindowId, sessionId: extraTarget.sessionId });
        assert.equal(response.success, true, JSON.stringify(response));
        const activeTabs = await chrome.tabs.query({ windowId: extraWindowId, active: true });
        assert.equal(activeTabs.length, 1);
        assert.equal(activeTabs[0].url, 'https://example.com/unmounted');
        const liveLinks = await runtime.repository.getLiveLinksForWindow(extraWindowId);
        assert.equal(liveLinks.length, 1);
        const targetPage = await runtime.repository.getContainerPage(extraTarget.sessionId, { limit: 10 });
        assert.equal(liveLinks[0].logicalId, targetPage.items[0].logicalId);
        assert.equal((await runtime.repository.getNode(extraSource.nodes[0].logicalId)) !== null, true);
        console.log('PASS: startup recovers a legitimately stored blank page');
    } catch (error) {
        failures.push(`blank target: ${error.message}`);
    }
    assert.deepEqual(failures, [], 'SWITCH_SESSION regressions');
    assert.equal(getBookmarkCallCounts().getSubTree || 0, 0, 'SWITCH_SESSION never calls getSubTree');
    assert.equal(Object.values(getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0), 0, 'SWITCH_SESSION makes zero bookmark API calls');
}

runTest().catch(error => {
    console.error(error);
    process.exitCode = 1;
});

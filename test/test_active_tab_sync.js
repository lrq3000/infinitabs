const assert = require('node:assert/strict');

// Startup active-tab recovery against the IndexedDB-primary runtime: live links reconcile through
// LiveTabSync and GET_SESSION_META reports the persisted active logical id plus activeNativeTabId
// without loading a session from bookmark folders.
async function runTest() {
    const {
        listeners,
        startBackgroundForTest,
        createBackgroundStore,
        seedLogicalSession,
        getBookmarkCallCounts
    } = await import('./mock_chrome.js');
    const windowId = 1;
    await chrome.windows.create({ id: windowId, focused: true, type: 'normal' });
    await chrome.tabs.create({ id: 101, windowId, active: true, url: 'https://example.com/active', title: 'Active Tab' });
    await chrome.tabs.create({ id: 102, windowId, active: false, url: 'https://example.com/other', title: 'Other Tab' });
    const store = createBackgroundStore();
    const seeded = await seedLogicalSession(store, {
        name: 'Startup Active',
        windowId,
        lastActiveIndex: 0,
        tabs: [
            { title: 'Active Tab', url: 'https://example.com/active', liveTabId: 101, index: 0 },
            { title: 'Other Tab', url: 'https://example.com/other', liveTabId: 102, index: 1 }
        ]
    });
    await chrome.storage.local.set({ windowToSession: { [windowId]: seeded.sessionId } });
    const runtime = await startBackgroundForTest({ store });
    await runtime.init({ isInstallation: true });

    const send = message => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 3000);
        listeners.onMessage(message, {}, response => {
            clearTimeout(timer);
            resolve(structuredClone(response));
        });
    });
    const meta = await send({ type: 'GET_SESSION_META', windowId });
    assert.equal(meta.sessionId, seeded.sessionId);
    assert.equal(meta.activeNativeTabId, 101);
    assert.equal(meta.lastActiveLogicalId, seeded.nodes[0].logicalId, 'Persisted active logical identity is reported');
    const page = await send({ type: 'GET_CONTAINER_PAGE', sessionId: seeded.sessionId, containerId: seeded.sessionId, limit: 10 });
    const activeItem = page.items.find(item => item.logicalId === seeded.nodes[0].logicalId);
    assert.ok(activeItem);
    assert.deepEqual(activeItem.liveTabIds, [101], 'LiveTabSync reconciles the active native tab to its stable logical id');
    assert.equal(getBookmarkCallCounts().getSubTree || 0, 0, 'startup active recovery must not call getSubTree');
    assert.equal(Object.values(getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0), 0);
    console.log('SUCCESS: Active tab correctly identified on startup.');
}

runTest().catch(error => {
    console.error(error);
    process.exit(1);
});

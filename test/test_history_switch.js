const assert = require('assert');

// Unmounting the active live tab must activate the previous native history tab when
// selectLastActiveTab is enabled, while keeping logical records durable in IndexedDB.
async function runTest() {
    console.log('Starting test_history_switch.js...');
    const {
        listeners,
        startBackgroundForTest,
        createBackgroundStore,
        getBookmarkCallCounts
    } = await import('./mock_chrome.js');

    await chrome.windows.create({ id: 1, focused: true, type: 'normal' });
    await chrome.tabs.create({ id: 201, windowId: 1, active: true, index: 0, url: 'https://example.test/1', title: 'Tab 1' });
    await chrome.tabs.create({ id: 202, windowId: 1, active: false, index: 1, url: 'https://example.test/2', title: 'Tab 2' });
    await chrome.tabs.create({ id: 203, windowId: 1, active: false, index: 2, url: 'https://example.test/3', title: 'Tab 3' });
    await chrome.storage.local.set({ selectLastActiveTab: true, maxTabHistory: 10 });
    const runtime = await startBackgroundForTest({ store: createBackgroundStore() });
    await runtime.init({ isInstallation: true });
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const send = message => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 5000);
        listeners.onMessage(message, {}, response => {
            clearTimeout(timer);
            resolve(structuredClone(response));
        });
    });

    // Activation sequence Tab 1 -> Tab 2 -> Tab 3. Mock tabs.update emits onActivated.
    for (const tabId of [201, 202, 203]) {
        await chrome.tabs.update(tabId, { active: true });
        await wait(5);
    }
    const sessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(sessionId, 'window bound to a logical session');
    const pageBefore = await runtime.repository.getContainerPage(sessionId, { limit: 10 });
    const logicalByNative = id => pageBefore.items.find(item => [...(runtime.repository.liveByLogicalId.get(item.logicalId) || [])].includes(id));
    const logical3 = logicalByNative(203);
    assert.ok(logical3, 'Tab 3 mapped to a logical record');
    const unmount3 = await send({ type: 'UNMOUNT_LOGICAL_TAB', windowId: 1, logicalId: logical3.logicalId });
    assert.equal(unmount3.success, true);
    await wait(20);
    const activeAfter3 = (await chrome.tabs.query({ windowId: 1, active: true }))[0];
    assert.strictEqual(activeAfter3?.id, 202, 'Tab 2 should be active after closing Tab 3');

    const pageMid = await runtime.repository.getContainerPage(sessionId, { limit: 10 });
    const logical2 = pageMid.items.find(item => [...(runtime.repository.liveByLogicalId.get(item.logicalId) || [])].includes(202));
    assert.ok(logical2, 'Tab 2 mapped to a logical record');
    const unmount2 = await send({ type: 'UNMOUNT_LOGICAL_TAB', windowId: 1, logicalId: logical2.logicalId });
    assert.equal(unmount2.success, true);
    await wait(20);
    const activeAfter2 = (await chrome.tabs.query({ windowId: 1, active: true }))[0];
    assert.strictEqual(activeAfter2?.id, 201, 'Tab 1 should be active after closing Tab 2');
    const remainingNodes = (await runtime.repository.store.readAll('nodes')).filter(node => node.sessionId === sessionId);
    assert.equal(remainingNodes.length, 3, 'All logical tabs remain saved after unmount');
    assert.equal((await runtime.repository.getLiveLinksForWindow(1)).length, 1, 'Only the remaining live tab keeps a live link');
    assert.equal(getBookmarkCallCounts().getSubTree || 0, 0);
    assert.equal(Object.values(getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0), 0);
    console.log('Test Passed!');
}

runTest().catch(error => {
    console.error('Test Failed:', error);
    process.exit(1);
});

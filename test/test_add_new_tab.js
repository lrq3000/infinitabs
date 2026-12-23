const assert = require('assert');

// Verifies ADD_NEW_TAB insertion/group inheritance against the repository-backed runtime:
// no legacy bookmark importer or bookmark getSubTree participates in creating the native tab
// or its logical record.
async function runTest() {
    console.log('Starting test_add_new_tab.js...');
    const {
        listeners,
        startBackgroundForTest,
        createBackgroundStore,
        getBookmarkCallCounts,
        getMockState
    } = await import('./mock_chrome.js');

    const window = await chrome.windows.create({ id: 1, focused: true });
    const tab1 = await chrome.tabs.create({ id: 11, windowId: window.id, active: false, index: 0, groupId: -1, title: 'Tab 1', url: 'https://example.test/one' });
    const tab2 = await chrome.tabs.create({ id: 12, windowId: window.id, active: true, index: 1, groupId: 444, title: 'Tab 2', url: 'https://example.test/two' });
    const runtime = await startBackgroundForTest({ store: createBackgroundStore() });
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const send = message => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 4000);
        listeners.onMessage(message, {}, response => {
            clearTimeout(timer);
            resolve(structuredClone(response));
        });
    });
    await startRuntimeInit(runtime);

    const createCalls = [];
    const groupCalls = [];
    const originalCreate = chrome.tabs.create;
    const originalGroup = chrome.tabs.group;
    chrome.tabs.create = async data => {
        createCalls.push({ ...data });
        return originalCreate(data);
    };
    chrome.tabs.group = async data => {
        groupCalls.push({ ...data });
        return originalGroup(data);
    };

    // Case 1: no Ctrl => insert right after active tab and inherit its group.
    const response = await send({ type: 'ADD_NEW_TAB', windowId: window.id, ctrlKey: false });
    assert.equal(response.success, true, JSON.stringify(response));
    assert.ok(response.logicalId, 'ADD_NEW_TAB must return the created logical id');
    assert.ok(createCalls.length >= 1, 'chrome.tabs.create should be called');
    assert.strictEqual(createCalls[0].index, tab2.index + 1, 'No Ctrl should insert after active tab');
    assert.strictEqual(groupCalls.length >= 1, true, 'Grouped active tab should trigger chrome.tabs.group');
    assert.strictEqual(groupCalls[0].groupId, 444, 'No Ctrl should inherit active tab group');
    const createdNative = (await chrome.tabs.query({ windowId: window.id })).find(tab => tab.id === response.tabId);
    assert.ok(createdNative, 'native tab exists');
    assert.equal(runtime.repository.liveByNativeTabId.get(response.tabId), response.logicalId);

    // Case 2: no active tab => omit index and group safely.
    for (const tab of await chrome.tabs.query({ windowId: window.id })) {
        await chrome.tabs.update(tab.id, { active: false });
    }
    assert.deepEqual(await chrome.tabs.query({ windowId: window.id, active: true }), [], 'deactivation setup must leave no active tab');
    createCalls.length = 0;
    groupCalls.length = 0;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out: second ADD_NEW_TAB')), 4000);
        listeners.onMessage({ type: 'ADD_NEW_TAB', windowId: window.id, ctrlKey: true }, {}, result => {
            clearTimeout(timer);
            resolve(result);
        });
    });
    assert.ok(createCalls.length >= 1, 'Second add tab call should be created');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(createCalls[0], 'index'), false, 'No active tab should omit insertion index');
    assert.strictEqual(groupCalls.length, 0, 'No active tab should not inherit/create group');
    const calls = getBookmarkCallCounts();
    assert.equal(calls.getSubTree || 0, 0, 'ADD_NEW_TAB must not call chrome.bookmarks.getSubTree');
    assert.equal(Object.values(calls).reduce((sum, count) => sum + count, 0), 0, 'ordinary tab creation makes zero bookmark calls');
    await wait(10);
    assert.ok(getMockState().tabs.length >= 3);
    console.log('test_add_new_tab.js passed.');
}

async function startRuntimeInit(runtime) {
    await runtime.init({ isInstallation: true });
}

runTest().catch(error => {
    console.error('test_add_new_tab.js failed:', error);
    process.exit(1);
});

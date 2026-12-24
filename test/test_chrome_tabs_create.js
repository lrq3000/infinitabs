const assert = require('assert');

// This test validates Ctrl-specific ADD_NEW_TAB insertion behavior against the repository-backed
// BackgroundRuntime. Native tab insertion/grouping still uses real chrome.tabs calls; the runtime
// is booted with the shared in-memory logical store instead of the removed legacy bookmark path.
async function runTest() {
    console.log('Starting test_chrome_tabs_create.js...');

    const {
        listeners,
        startBackgroundForTest,
        createBackgroundStore,
        getBookmarkCallCounts
    } = await import('./mock_chrome.js');

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const sendMessage = (message) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 4000);
        listeners.onMessage(message, {}, (response) => {
            clearTimeout(timer);
            resolve(response);
        });
    });

    // Extend mock query for this test so group filtering is realistic.
    const originalQuery = chrome.tabs.query;
    chrome.tabs.query = async (queryInfo) => {
        const tabs = await originalQuery(queryInfo);
        if (queryInfo.groupId === undefined) return tabs;
        return tabs.filter((tab) => tab.groupId === queryInfo.groupId);
    };

    // Seed the fixture window/tabs before booting the runtime so its initial binding imports them.
    const window = await chrome.windows.create({ focused: true });
    const groupedA = await chrome.tabs.create({ windowId: window.id, active: false, index: 0, groupId: 7, title: 'Grouped A' });
    const groupedB = await chrome.tabs.create({ windowId: window.id, active: true, index: 2, groupId: 7, title: 'Grouped B Active' });
    await chrome.tabs.create({ windowId: window.id, active: false, index: 3, groupId: -1, title: 'Ungrouped tail' });

    const runtime = await startBackgroundForTest({ store: createBackgroundStore() });
    await runtime.init({ isInstallation: true });
    await wait(100);

    // Wrap only the tested operation's calls; setup calls above are not captured.
    const originalCreate = chrome.tabs.create;
    const originalGroup = chrome.tabs.group;
    const createCalls = [];
    const groupCalls = [];

    chrome.tabs.create = async (data) => {
        createCalls.push({ ...data });
        return originalCreate(data);
    };
    chrome.tabs.group = async (data) => {
        groupCalls.push({ ...data });
        return originalGroup(data);
    };

    // Case 1: Ctrl + grouped active tab => insert after highest index in that group.
    const firstResponse = await sendMessage({ type: 'ADD_NEW_TAB', windowId: window.id, ctrlKey: true });
    assert.strictEqual(firstResponse.success, true, JSON.stringify(firstResponse));

    assert.ok(createCalls.length >= 1, 'chrome.tabs.create should be called for Ctrl + grouped path');
    assert.strictEqual(createCalls[0].index, groupedB.index + 1, 'Ctrl + grouped should insert after highest group index');
    assert.ok(groupCalls.length >= 1, 'Ctrl + grouped should preserve group via chrome.tabs.group');
    assert.strictEqual(groupCalls[0].groupId, 7, 'Ctrl + grouped should keep original group');

    // Case 2: Ctrl + ungrouped active tab => omit index and avoid grouping.
    const allTabsBeforeUngroupedCase = await chrome.tabs.query({ windowId: window.id });
    for (const tab of allTabsBeforeUngroupedCase) {
        await chrome.tabs.update(tab.id, { active: false });
    }
    const ungrouped = await chrome.tabs.create({ windowId: window.id, active: true, index: 5, groupId: -1, title: 'Ungrouped Active' });
    assert.ok(ungrouped, 'Ungrouped active tab should be created for scenario setup');
    const createCallCountBeforeSecondCtrl = createCalls.length;

    const secondResponse = await sendMessage({ type: 'ADD_NEW_TAB', windowId: window.id, ctrlKey: true });
    assert.strictEqual(secondResponse.success, true, JSON.stringify(secondResponse));

    assert.ok(createCalls.length > createCallCountBeforeSecondCtrl, 'Second Ctrl path should call create again');
    const secondCtrlCreateCall = createCalls[createCalls.length - 1];
    assert.strictEqual(Object.prototype.hasOwnProperty.call(secondCtrlCreateCall, 'index'), false, 'Ctrl + ungrouped should omit insertion index');
    assert.strictEqual(groupCalls.length, 1, 'Ctrl + ungrouped should not call chrome.tabs.group');
    assert.strictEqual(Object.values(getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0), 0, 'ADD_NEW_TAB must not touch bookmark APIs');

    console.log('test_chrome_tabs_create.js passed.');
}

runTest().catch((error) => {
    console.error('test_chrome_tabs_create.js failed:', error);
    process.exit(1);
});

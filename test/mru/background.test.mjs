import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserFixture } from './browser-fixture.mjs';
import { createMruChromeAdapter } from '../../src/mru/wiring.js';

// Lane B1 replaces the legacy bookmark-backed background import with this wiring port. The test exercises the exact
// factory and message routing contract a background runtime uses, without touching the forbidden background.js file.
test('background-facing MRU wiring routes messages, never adds phantom sessions and preserves logical nodes on unmount', async () => {
    const browser = await BrowserFixture.create();
    const mru = createMruChromeAdapter({
        chrome: browser.chrome,
        repository: browser.repository,
        liveSync: browser.liveSync,
        windowToSessionRef: () => browser.windowToSession,
        getWindowSessionId: windowId => browser.windowToSession[String(windowId)] ?? null,
        logger: { warn: () => {} }
    });
    mru.start();
    await mru.ready();
    const sessionsBefore = await browser.repository.listSessions();
    const send = async message => {
        if (typeof message?.type !== 'string' || !message.type.startsWith('MRU_')) return undefined;
        try { return await mru.handleMessage(message); }
        catch (error) { return { error: error.message }; }
    };
    assert.equal(await send({ type: 'GET_SESSION_LIST' }), undefined, 'non-MRU messages stay with the background router');
    const query = await send({ type: 'MRU_QUERY', sourceWindowId: 1 });
    assert.ok(Array.isArray(query.items), JSON.stringify(query));
    assert.equal((await browser.repository.listSessions()).length, sessionsBefore.length, 'switcher UI must not become a saved session');
    assert.deepEqual(browser.bookmarkCalls, []);
    // LiveTabSync hook compatibility: both the contract method and the legacy alias record logical visits.
    await mru.observeLogicalVisit('logical-b', 1);
    await mru.onTabVisited('logical-c', 2);
    assert.deepEqual(mru.recencyStore.entries().map(record => record.logicalId), ['logical-c', 'logical-b']);
    // Errors from MRU validation surface to the router as catchable rejections in real background usage.
    const aborted = await send({ type: 'MRU_DELETE', sourceWindowId: 1, sourceSessionId: 'stale', key: 'tab:logical-b' });
    assert.match(aborted.error, /Source session changed/);
    assert.ok(await browser.repository.getNode('logical-b'), 'stale-source rejection leaves the logical node intact');
    // Unmount preserves the logical node; explicit delete removes only that logical node.
    const unmount = await send({ type: 'MRU_UNMOUNT', sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-a' });
    assert.deepEqual(unmount, { success: true });
    assert.equal([...browser.tabs.values()].some(tab => tab.url === 'https://a.test'), false);
    assert.ok(await browser.repository.getNode('logical-a'), 'unmount must preserve the logical node');
    assert.ok(browser.messages.some(message => message.type === 'MRU_UPDATED'), 'mutations broadcast a refresh');
    const deleted = await send({ type: 'MRU_DELETE', sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-b' });
    assert.deepEqual(deleted, { success: true });
    assert.equal(await browser.repository.getNode('logical-b'), null);
    assert.deepEqual(browser.bookmarkCalls, [], 'wiring must not call any chrome.bookmarks method');
});

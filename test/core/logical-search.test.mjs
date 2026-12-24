import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import {
    LogicalSearch,
    parseLogicalSearchQuery,
    matchesLogicalSearchNode,
    logicalNodeSearchTexts
} from '../../src/core/logical-search.js';

const createHarness = async (yieldEveryPages = 4) => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    let counter = 0;
    const repository = new LogicalRepository({
        store: driver,
        pipeline,
        cacheSize: 32,
        createUuid: () => `logical-${++counter}`,
        clock: () => 1000 + counter
    });
    await repository.init();
    const pageRequests = [];
    const originalGetContainerPage = repository.getContainerPage.bind(repository);
    repository.getContainerPage = async (containerId, options = {}) => {
        pageRequests.push({ containerId, ...options });
        return originalGetContainerPage(containerId, options);
    };
    let yields = 0;
    const search = new LogicalSearch({
        repository,
        yieldEveryPages,
        yieldToEventLoop: async () => { yields += 1; }
    });
    const createSession = async name => {
        const receipt = await repository.createSession({ name });
        await receipt.materialized;
        return receipt.value;
    };
    const createTab = async (sessionId, title, url, anchorLogicalId = null, containerId = null) => {
        const receipt = await repository.createTab({
            sessionId,
            containerId: containerId ?? sessionId,
            url,
            title,
            anchorLogicalId,
            relation: 'after'
        });
        await receipt.materialized;
        return receipt.value;
    };
    const createGroup = async (sessionId, name, color = 'blue', anchorLogicalId = null, containerId = null) => {
        const receipt = await repository.createGroup({
            sessionId,
            containerId: containerId ?? sessionId,
            name,
            color,
            anchorLogicalId,
            relation: 'after'
        });
        await receipt.materialized;
        return receipt.value;
    };
    return {
        driver,
        pipeline,
        repository,
        search,
        pageRequests,
        get yields() { return yields; },
        resetPageRequests: () => { pageRequests.length = 0; },
        createSession,
        createTab,
        createGroup
    };
};

test('query parser and matcher use group name for groups and tab title/url for tabs', () => {
    assert.deepEqual(parseLogicalSearchQuery('  "Exact Phrase"  beta  BETA '), ['exact phrase', 'beta', 'beta']);
    const group = { logicalId: 'g', kind: 'group', name: 'Research Folder', color: 'blue' };
    const tab = { logicalId: 't', kind: 'tab', title: 'Café Notes', url: 'https://example.test/Cafe' };
    assert.deepEqual(logicalNodeSearchTexts(group), { title: 'research folder', url: '' });
    assert.equal(matchesLogicalSearchNode(group, ['research']), true);
    assert.equal(matchesLogicalSearchNode(group, ['title-that-does-not-exist']), false);
    assert.equal(matchesLogicalSearchNode(tab, ['café']), true);
    assert.equal(matchesLogicalSearchNode(tab, ['/cafe']), true);
    assert.equal(matchesLogicalSearchNode(tab, []), false);
});

test('search scans bounded container pages with cursor continuation, yields between pages, and decorates liveTabIds', async () => {
    const h = await createHarness(2);
    const session = await h.createSession('Work');
    const matching = [];
    for (let index = 0; index < 250; index += 1) {
        matching.push(await h.createTab(session.sessionId, `Tab ${index}`, `https://example.test/${index}`));
    }
    // One live attachment on a matching node verifies liveTabIds decoration without a live-only filter.
    await h.repository.attachLive({ nativeTabId: 900, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://example.test/0', lastKnownTitle: 'Tab 0' }, matching[0].logicalId);
    h.resetPageRequests();
    const page1 = await h.search.search({
        sessionId: session.sessionId,
        query: 'tab',
        limit: 3,
        searchToken: 'token-1'
    });
    assert.equal(page1.matches.length, 3);
    assert.equal(page1.searchToken, 'token-1');
    assert.ok(page1.nextCursor, 'continuation cursor required');
    assert.equal(typeof page1.nextCursor, 'string');
    assert.equal(page1.matches[0].logicalId, matching[0].logicalId);
    assert.deepEqual(page1.matches[0].liveTabIds, [900]);
    assert.deepEqual(page1.matches[1].liveTabIds, []);
    assert.ok(h.pageRequests.every(request => request.limit <= 200), 'scan page size must stay bounded');
    assert.equal(h.pageRequests.length, 1, 'first page matched within first bounded scan page');

    // Consume all pages to verify cursor paging returns every match exactly once and yields on scan pages.
    const allMatches = [...page1.matches];
    let cursor = page1.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 300) {
        const page = await h.search.search({
            sessionId: session.sessionId,
            query: 'tab',
            limit: 3,
            cursor,
            searchToken: 'token-1'
        });
        assert.equal(page.searchToken, 'token-1');
        for (const item of page.matches) {
            assert.equal(typeof item.liveTabIds, 'object');
            assert.ok(Array.isArray(item.liveTabIds));
        }
        allMatches.push(...page.matches);
        cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
    assert.equal(allMatches.length, matching.length);
    assert.deepEqual(new Set(allMatches.map(match => match.logicalId)), new Set(matching.map(match => match.logicalId)));
});

test('search yields to the event loop between bounded scan pages', async () => {
    const h = await createHarness(2);
    const session = await h.createSession('Large');
    for (let index = 0; index < 350; index += 1) {
        await h.createTab(session.sessionId, `Entry ${index}`, `https://example.test/entry/${index}`);
    }
    await h.createTab(session.sessionId, 'Needle at end', 'https://example.test/needle');
    h.resetPageRequests();
    const response = await h.search.search({ sessionId: session.sessionId, query: 'needle', limit: 50 });
    assert.equal(response.matches.length, 1);
    assert.equal(response.nextCursor, null);
    assert.ok(h.pageRequests.length >= 4, 'must scan multiple bounded pages');
    assert.ok(h.pageRequests.every(request => request.limit <= 200), 'scan page sizes remain bounded');
    assert.ok(h.yields >= 1, 'yield hook must run between scan pages');
});

test('liveOnly filtering uses live associations without scanning all nodes', async () => {
    const h = await createHarness(1);
    const session = await h.createSession('Live');
    const liveNode = await h.createTab(session.sessionId, 'Alpha live', 'https://example.test/live');
    const unmountedNode = await h.createTab(session.sessionId, 'Alpha saved', 'https://example.test/saved');
    await h.repository.attachLive({ nativeTabId: 501, windowId: 7, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: liveNode.url, lastKnownTitle: liveNode.title }, liveNode.logicalId);
    const response = await h.search.search({
        sessionId: session.sessionId,
        query: 'alpha',
        liveOnly: true,
        limit: 10,
        searchToken: 42
    });
    assert.deepEqual(response.matches.map(match => match.logicalId), [liveNode.logicalId]);
    assert.deepEqual(response.matches[0].liveTabIds, [501]);
    assert.notEqual(unmountedNode.logicalId, liveNode.logicalId);
    assert.equal(response.searchToken, 42);
});

test('search traverses nested groups in logical order and searches group names', async () => {
    const h = await createHarness(2);
    const session = await h.createSession('Nested');
    const rootTabA = await h.createTab(session.sessionId, 'Before', 'https://example.test/before');
    const group = await h.createGroup(session.sessionId, 'Reading List', 'green');
    const childTab = await h.createTab(session.sessionId, 'Inside Group', 'https://example.test/inside', null, group.logicalId);
    const nested = await h.createGroup(session.sessionId, 'Deep Focus', 'red', null, group.logicalId);
    const nestedTab = await h.createTab(session.sessionId, 'Deep Tab', 'https://example.test/deep', null, nested.logicalId);
    const rootTabZ = await h.createTab(session.sessionId, 'After', 'https://example.test/after');
    const response = await h.search.search({
        sessionId: session.sessionId,
        query: 'e',
        limit: 20
    });
    const ids = response.matches.map(item => item.logicalId);
    assert.ok(ids.includes(group.logicalId), 'group name is matched');
    assert.ok(ids.includes(childTab.logicalId));
    assert.ok(ids.includes(nested.logicalId));
    assert.ok(ids.includes(nestedTab.logicalId));
    assert.equal(response.nextCursor, null);
    assert.ok(ids.indexOf(rootTabA.logicalId) < ids.indexOf(group.logicalId));
    assert.ok(ids.indexOf(group.logicalId) < ids.indexOf(childTab.logicalId));
    assert.ok(ids.indexOf(childTab.logicalId) < ids.indexOf(nested.logicalId));
    assert.ok(ids.indexOf(nested.logicalId) < ids.indexOf(nestedTab.logicalId));
    assert.ok(ids.indexOf(rootTabZ.logicalId) > ids.indexOf(nestedTab.logicalId));
});

test('cursor validation rejects malformed or cross-session cursors and empty queries short-circuit', async () => {
    const h = await createHarness();
    const session = await h.createSession('A');
    await h.createTab(session.sessionId, 'Alpha', 'https://example.test/a');
    const empty = await h.search.search({ sessionId: session.sessionId, query: '   ', searchToken: 'empty' });
    assert.deepEqual(empty, { matches: [], nextCursor: null, searchToken: 'empty' });
    await assert.rejects(() => h.search.search({ sessionId: session.sessionId, query: 'a', cursor: 'not-json' }), /Invalid logical search cursor/);
    await assert.rejects(() => h.search.search({ sessionId: 'other-session', query: 'a', cursor: JSON.stringify({ v: 1, sessionId: session.sessionId, stack: [{ containerId: session.sessionId, afterLabel: null }] }) }), /another session/);
    await assert.rejects(() => h.search.search({ sessionId: session.sessionId, query: 'a', limit: 0 }), /limit/);
});

test('search validates explicit containerId and cursor frame ownership by session', async () => {
    const h = await createHarness();
    const sessionA = await h.createSession('Ownership A');
    const sessionB = await h.createSession('Ownership B');
    const groupA = await h.createGroup(sessionA.sessionId, 'Group A', 'blue');
    const groupB = await h.createGroup(sessionB.sessionId, 'Group B', 'red');
    await h.createTab(sessionB.sessionId, 'Foreign Needle', 'https://foreign.test/needle', null, groupB.logicalId);
    await h.createTab(sessionA.sessionId, 'Own Needle', 'https://own.test/needle', null, groupA.logicalId);

    // Explicit foreign group/root container is rejected before any container page scan.
    h.resetPageRequests();
    await assert.rejects(
        () => h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: groupB.logicalId }),
        /does not belong to session/
    );
    await assert.rejects(
        () => h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: sessionB.sessionId }),
        /does not belong to session/
    );
    assert.equal(h.pageRequests.length, 0, 'foreign container rejection happens before scanning pages');

    // Same-session group container and a tab logical ID passed as container are handled correctly.
    const ownGroup = await h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: groupA.logicalId });
    assert.deepEqual(ownGroup.matches.map(match => match.title), ['Own Needle']);
    await assert.rejects(
        () => h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: 'missing-container' }),
        /does not belong to session/
    );

    // Forged cursor claiming the same session but traversing another session's group is rejected.
    const forgedCursor = JSON.stringify({
        v: 1,
        sessionId: sessionA.sessionId,
        stack: [{ containerId: groupB.logicalId, afterLabel: null }]
    });
    h.resetPageRequests();
    await assert.rejects(
        () => h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: groupB.logicalId, cursor: forgedCursor }),
        /does not belong to session/
    );
    assert.equal(h.pageRequests.length, 0, 'foreign cursor frame is rejected before scanning pages');
    // Without an explicit containerId the cursor frame ownership check must independently reject it.
    h.resetPageRequests();
    await assert.rejects(
        () => h.search.search({ sessionId: sessionA.sessionId, query: 'needle', containerId: null, cursor: forgedCursor }),
        /does not belong to session/
    );
    assert.equal(h.pageRequests.length, 0, 'foreign cursor frame rejected with containerId null before scanning pages');

    // Cursor traversal frames legitimately include nested same-session group containers.
    let page = await h.search.search({ sessionId: sessionA.sessionId, query: 'needle', limit: 1, containerId: groupA.logicalId });
    assert.equal(page.matches.length, 1);
    const second = await h.search.search({
        sessionId: sessionA.sessionId,
        query: 'needle',
        limit: 1,
        containerId: groupA.logicalId,
        cursor: page.nextCursor
    });
    assert.equal(second.matches.length, 0);
});

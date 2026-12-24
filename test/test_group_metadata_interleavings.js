// Repository-backed metadata/group event interleaving regressions.
// Deferred-write completion is observed in IndexedDB-backed logical records; newer native
// metadata always wins, group renames update the same logical container, and ordinary event
// paths never read/write chrome.bookmarks.
const assert = require('node:assert/strict');
const { GroupLifecycleFixture: Fixture } = require('./group_lifecycle_fixture.js');
const { GroupLifecycleSuite } = require('./group_lifecycle_suite.js');
const suite = new GroupLifecycleSuite('group metadata', 7);

async function main() {
    const f = await new Fixture().prepare(8);
    await f.start();
    f.mock.resetBookmarkCallCounts();

    await suite.check('older combined group/metadata event cannot roll back a newer navigation', async () => {
        const tab = await f.createTab(1, -1, { title: 'Initial', url: 'https://example.test/initial', active: true });
        await f.drain();
        const logicalId = (await f.logical(tab)).logicalId;
        const group = f.addGroup(1, 'Combined', 'blue');
        const entered = Fixture.gate();
        const release = Fixture.gate();
        let held = false;
        f.hooks.tab = async id => {
            if (id === tab.id && !held) {
                held = true;
                entered.release();
                await release.promise;
            }
        };
        tab.groupId = group.id;
        const older = f.emit('tabs.onUpdated', tab.id, {
            groupId: group.id,
            url: 'https://example.test/older',
            title: 'Older'
        }, { ...structuredClone(tab), groupId: group.id, url: 'https://example.test/older', title: 'Older' });
        await entered.promise;
        tab.url = 'https://example.test/latest';
        tab.title = 'Latest';
        f.emit('tabs.onUpdated', tab.id, { url: tab.url, title: tab.title }, structuredClone(tab));
        await Fixture.until(async () => (await f.logical(tab))?.title === 'Latest', 'newer navigation applied while older group event is held');
        release.release();
        await older;
        await f.drain();
        f.hooks.tab = null;
        const row = await f.logical(tab);
        assert.equal(row.logicalId, logicalId, 'stable logical id');
        assert.equal(row.title, 'Latest', 'older combined event must not roll back newer title');
        assert.equal(row.url, 'https://example.test/latest', 'older combined event must not roll back newer URL');
        assert.ok(row.groupId, 'group change still applied');
        assert.deepEqual(row.liveTabIds, [tab.id]);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('creation in a group resolves final metadata and keeps stable logical id', async () => {
        const group = f.addGroup(2, 'Created group', 'green');
        const tab = f.addTab(2, group.id, { title: 'Initial', url: 'https://example.test/create-initial' });
        tab.url = 'https://example.test/create-final';
        tab.title = 'Final';
        f.emit('tabs.onCreated', structuredClone(tab));
        const row = await Fixture.until(async () => {
            const current = await f.logical(tab);
            return current && current.title === 'Final' ? current : null;
        }, 'created tab attached with final metadata');
        assert.equal(row.url, 'https://example.test/create-final');
        assert.ok(row.groupId, 'created grouped tab is in a logical group container');
        const stableId = row.logicalId;
        tab.title = 'After creation';
        f.emit('tabs.onUpdated', tab.id, { title: 'After creation' }, structuredClone(tab));
        await Fixture.until(async () => (await f.logical(tab))?.title === 'After creation', 'follow-up metadata update applied');
        assert.equal((await f.logical(tab)).logicalId, stableId);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('native group rename during placement reuses final name/color and one logical group', async () => {
        const group = f.addGroup(3, 'Initial name', 'red');
        const entered = Fixture.gate();
        const release = Fixture.gate();
        let held = false;
        f.hooks.groupGet = async groupId => {
            if (groupId === group.id && !held) {
                held = true;
                entered.release();
                await release.promise;
                const current = f.groups.get(group.id);
                current.title = 'Final name';
                current.color = 'blue';
            }
        };
        const tab = await f.createTab(3, group.id, { title: 'Placed tab', url: 'https://example.test/placed', active: true });
        await entered.promise;
        release.release();
        await f.drain();
        f.hooks.groupGet = null;
        const row = await Fixture.until(async () => {
            const current = await f.logical(tab);
            return current && current.groupId ? current : null;
        }, 'tab placed into logical group');
        const session = await f.session(3);
        const groups = Object.values(session.groups);
        assert.equal(groups.length, 1, 'exactly one logical group container');
        assert.equal(groups[0].name, 'Final name');
        assert.equal(groups[0].color, 'blue');
        assert.equal(row.groupId, groups[0].groupId);
        const logicalGroupId = groups[0].groupId;
        await chrome.tabGroups.update(group.id, { title: 'Later bound rename', color: 'pink' });
        await Fixture.until(async () => (await f.session(3)).groups[logicalGroupId]?.name === 'Later bound rename', 'later rename applied');
        assert.equal((await f.session(3)).groups[logicalGroupId].groupId, logicalGroupId, 'group identity stable across rename');
        assert.equal((await f.logical(tab)).groupId, logicalGroupId);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('ordinary URL-only and title-only updates keep logical metadata coherent', async () => {
        const tab = await f.createTab(4, -1, { title: 'Start', url: 'https://example.test/start', active: true });
        await f.drain();
        const initial = await f.logical(tab);
        tab.url = 'https://example.test/url-only';
        f.emit('tabs.onUpdated', tab.id, { url: tab.url }, structuredClone(tab));
        await Fixture.until(async () => (await f.logical(tab))?.url === 'https://example.test/url-only', 'url-only update applied');
        let row = await f.logical(tab);
        assert.equal(row.title, 'Start', 'title unchanged by url-only update');
        assert.equal(row.logicalId, initial.logicalId);
        tab.title = 'Title only';
        f.emit('tabs.onUpdated', tab.id, { title: tab.title }, structuredClone(tab));
        await Fixture.until(async () => (await f.logical(tab))?.title === 'Title only', 'title-only update applied');
        row = await f.logical(tab);
        assert.equal(row.url, 'https://example.test/url-only', 'url unchanged by title-only update');
        assert.deepEqual(row.liveTabIds, [tab.id]);
        assert.equal(row.logicalId, initial.logicalId);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('newer navigation supersedes an older held metadata write', async () => {
        const tab = await f.createTab(5, -1, { title: 'Start', url: 'https://example.test/mstart', active: true });
        await f.drain();
        const initial = await f.logical(tab);
        const entered = Fixture.gate();
        const release = Fixture.gate();
        const originalUpdate = f.runtime.repository.updateTabMetadata.bind(f.runtime.repository);
        let held = false;
        f.runtime.repository.updateTabMetadata = async (logicalId, metadata, options) => {
            if (logicalId === initial.logicalId && metadata.title === 'Older' && !held) {
                held = true;
                entered.release();
                await release.promise;
            }
            return originalUpdate(logicalId, metadata, options);
        };
        try {
            tab.url = 'https://example.test/older';
            tab.title = 'Older';
            f.emit('tabs.onUpdated', tab.id, { url: tab.url, title: tab.title }, structuredClone(tab));
            await entered.promise;
            tab.url = 'https://example.test/newest';
            tab.title = 'Newest';
            f.emit('tabs.onUpdated', tab.id, { url: tab.url, title: tab.title }, structuredClone(tab));
            release.release();
            await Fixture.until(async () => (await f.logical(tab))?.title === 'Newest', 'newer payload wins after held write');
        } finally {
            f.runtime.repository.updateTabMetadata = originalUpdate;
        }
        f.hooks.tab = null;
        const row = await f.logical(tab);
        assert.equal(row.logicalId, initial.logicalId);
        assert.equal(row.url, 'https://example.test/newest');
        assert.equal(row.title, 'Newest');
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('group rename and tab navigation concurrently preserve both updates', async () => {
        const group = f.addGroup(6, 'Before rename', 'blue');
        const tab = await f.createTab(6, group.id, { title: 'Original', url: 'https://example.test/original', active: true });
        await f.drain();
        await Fixture.until(async () => (await f.logical(tab))?.groupId, 'group mapped before interleaving');
        const initial = await f.logical(tab);
        const groupLogicalId = initial.groupId;
        tab.url = 'https://example.test/navigated';
        tab.title = 'Navigated';
        await Promise.all([
            chrome.tabGroups.update(group.id, { title: 'After rename', color: 'red' }),
            f.emit('tabs.onUpdated', tab.id, { url: tab.url, title: tab.title }, structuredClone(tab))
        ]);
        await f.drain();
        await Fixture.until(async () => {
            const row = await f.logical(tab);
            return row.title === 'Navigated' && (await f.session(6)).groups[groupLogicalId]?.name === 'After rename';
        }, 'both group rename and navigation settled');
        const row = await f.logical(tab);
        assert.equal(row.logicalId, initial.logicalId);
        assert.equal(row.url, 'https://example.test/navigated');
        assert.equal((await f.session(6)).groups[groupLogicalId].color, 'red');
        assert.equal(Object.values((await f.session(6)).groups).length, 1);
        assert.equal(f.bookmarkCallTotal(), 0);
    });

    await suite.check('unmounted saved-only tab metadata stays isolated from live event interleavings', async () => {
        const sessionId = f.sessions.get(7);
        const savedReceipt = await f.runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://example.test/saved', title: 'Saved' });
        await savedReceipt.materialized;
        const live = await f.createTab(7, -1, { title: 'Live', url: 'https://example.test/live', active: true });
        await f.drain();
        for (let index = 0; index < 5; index += 1) {
            live.url = `https://example.test/live-${index}`;
            live.title = `Live ${index}`;
            f.emit('tabs.onUpdated', live.id, { url: live.url, title: live.title }, structuredClone(live));
        }
        await f.drain();
        await Fixture.until(async () => (await f.logical(live))?.title === 'Live 4', 'live tab updates applied');
        const savedRow = await f.runtime.repository.getNode(savedReceipt.value.logicalId);
        assert.equal(savedRow.title, 'Saved');
        assert.equal(savedRow.url, 'https://example.test/saved');
        assert.deepEqual(await f.runtime.repository.getLiveLinksForLogical(savedReceipt.value.logicalId), []);
        assert.equal(f.bookmarkCallTotal(), 0);
    });
}

suite.run(main);

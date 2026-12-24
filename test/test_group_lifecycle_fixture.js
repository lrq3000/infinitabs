const assert = require('node:assert/strict');
const { GroupLifecycleFixture: Fixture } = require('./group_lifecycle_fixture.js');
const { GroupLifecycleSuite } = require('./group_lifecycle_suite.js');
const suite = new GroupLifecycleSuite('group fixture', 1);

async function main() {
    const f = await new Fixture().prepare(2);
    const group = f.addGroup(1, 'Saved group', 'blue');
    const tab = await f.createTab(1, group.id, { title: 'Grouped tab', url: 'https://example.test/grouped' });
    await f.start();
    const session = await f.session(1);
    assert.equal(session.sessionId, f.sessions.get(1), 'Window 1 is bound to its persisted UUID session id');
    const groupEntries = Object.values(session.groups);
    assert.equal(groupEntries.length, 1, 'Native group maps to exactly one logical group container');
    assert.equal(groupEntries[0].name, 'Saved group');
    assert.equal(groupEntries[0].color, 'blue');
    const row = await f.logical(tab);
    assert.ok(row, 'Live native tab is attached to a logical record');
    assert.equal(row.groupId, groupEntries[0].groupId, 'Grouped native tab belongs to the logical group container');
    assert.equal(row.title, 'Grouped tab');
    assert.equal(f.bookmarkCallTotal(), 0, 'Repository-backed group fixture startup makes zero bookmark API calls');
    const second = await f.session(2);
    assert.equal(second.sessionId, f.sessions.get(2));
    assert.equal(second.logicalTabs.length, 0);
}

suite.run(() => suite.check('repository-backed fixture seeds stable logical groups and bindings', main));

import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';

const importerModule = await import('../../src/core/bookmark-importer.js').catch(() => ({}));
const {
    buildSessionImportPlan,
    validateBookmarkImportPlan,
    BookmarkImportValidationError,
    collectSessionLinksForShadowContainers,
    BookmarkImporter
} = importerModule;

function requireImporterExports() {
    assert.equal(typeof buildSessionImportPlan, 'function', 'implement buildSessionImportPlan');
    assert.equal(typeof validateBookmarkImportPlan, 'function', 'implement validateBookmarkImportPlan');
}

function folder(id, title, children = []) {
    return { id, title, children };
}

function bookmark(id, title, url) {
    return { id, title, url };
}

function createUuidFactory(prefix = 'logical') {
    let counter = 0;
    const calls = [];
    const createUuid = () => {
        counter++;
        const value = `${prefix}-${counter}`;
        calls.push(value);
        return value;
    };
    createUuid.calls = calls;
    return createUuid;
}

test('buildSessionImportPlan maps a session folder with root tabs into a session container, tab nodes and shadow links', () => {
    requireImporterExports();
    const session = folder('sess-bookmark', 'Work session', [
        bookmark('bm-tab-1', 'Example', 'https://example.com/'),
        bookmark('bm-tab-2', 'Docs', 'https://docs.example/')
    ]);
    const original = structuredClone(session);
    const createUuid = createUuidFactory();
    const labelIndexes = [];
    const initialLabel = index => {
        labelIndexes.push(index);
        return (index + 1) * 1000;
    };
    const plan = buildSessionImportPlan(session, { createUuid, initialLabel });
    assert.deepEqual(session, original, 'input bookmark subtree is not mutated');
    assert.equal(plan.sessionPlan.sessionId, 'logical-1');
    assert.equal(plan.sessionPlan.bookmarkContainerId, 'sess-bookmark');
    assert.equal(plan.sessionPlan.title, 'Work session');
    assert.equal(plan.sessionPlan.rootItemCount, 2);
    assert.equal(plan.sessionPlan.logicalTabCount, 2);
    assert.deepEqual(plan.sessionPlan.children, ['logical-2', 'logical-3']);
    assert.deepEqual(plan.groupNodes, []);
    assert.equal(plan.tabNodes.length, 2);
    assert.deepEqual(labelIndexes, [0, 1], 'initialLabel called in bookmark order per container');
    assert.equal(createUuid.calls.length, 3, 'one UUID for the session and one per node');
    const tab1 = plan.tabNodes[0];
    assert.deepEqual(tab1, {
        logicalId: 'logical-2',
        sessionId: 'logical-1',
        kind: 'tab',
        containerId: 'logical-1',
        label: 1000,
        revision: 0,
        url: 'https://example.com/',
        title: 'Example'
    });
    const tab2 = plan.tabNodes[1];
    assert.equal(tab2.logicalId, 'logical-3');
    assert.equal(tab2.containerId, 'logical-1');
    assert.equal(tab2.label, 2000);
    assert.equal(tab2.kind, 'tab');
    for (const node of plan.tabNodes) {
        assert.notEqual(node.logicalId, 'bm-tab-1');
        assert.notEqual(node.logicalId, 'bm-tab-2');
        assert.notEqual(node.logicalId, node.title);
        assert.ok(node.logicalId.startsWith('logical-'));
    }
    assert.deepEqual(plan.links, [
        {
            bookmarkId: 'bm-tab-1',
            logicalId: 'logical-2',
            kind: 'tab',
            baseTitle: 'Example',
            baseUrl: 'https://example.com/',
            baseParentBookmarkId: 'sess-bookmark',
            lastExportedRevision: 0,
            updatedAt: 0
        },
        {
            bookmarkId: 'bm-tab-2',
            logicalId: 'logical-3',
            kind: 'tab',
            baseTitle: 'Docs',
            baseUrl: 'https://docs.example/',
            baseParentBookmarkId: 'sess-bookmark',
            lastExportedRevision: 0,
            updatedAt: 0
        }
    ]);
    assert.equal(validateBookmarkImportPlan(plan), true);
});

test('buildSessionImportPlan maps group folders, nested groups, per-container labels, counters and base links', () => {
    requireImporterExports();
    const session = folder('sess', 'Main', [
        bookmark('root-tab-0', 'Root tab 0', 'https://root0.example/'),
        folder('g-1', 'Dev [blue]', [
            bookmark('inner-tab-0', 'Inner tab 0', 'https://inner0.example/'),
            folder('g-2', 'Sub [red]', [
                bookmark('deep-tab-0', 'Deep tab 0', 'https://deep0.example/')
            ]),
            bookmark('inner-tab-1', 'Inner tab 1', 'https://inner1.example/')
        ]),
        bookmark('root-tab-1', 'Root tab 1', 'https://root1.example/')
    ]);
    const createUuid = createUuidFactory();
    const labelsSeen = [];
    const initialLabel = index => {
        labelsSeen.push(index);
        return (index + 1) * 10;
    };
    const plan = buildSessionImportPlan(session, { createUuid, initialLabel, now: 123456 });
    assert.equal(plan.sessionPlan.sessionId, 'logical-1');
    assert.equal(plan.sessionPlan.bookmarkContainerId, 'sess');
    assert.equal(plan.sessionPlan.rootItemCount, 3);
    assert.equal(plan.sessionPlan.logicalTabCount, 5);
    assert.deepEqual(plan.sessionPlan.children, ['logical-2', 'logical-3', 'logical-8']);
    assert.deepEqual(plan.groupNodes.map(node => node.logicalId), ['logical-3', 'logical-5']);
    assert.deepEqual(plan.tabNodes.map(node => node.logicalId), ['logical-2', 'logical-4', 'logical-6', 'logical-7', 'logical-8']);
    assert.deepEqual(labelsSeen, [0, 1, 0, 1, 0, 2, 2], 'labels restart per container in depth-first bookmark order');
    const [g1, g2] = plan.groupNodes;
    assert.deepEqual(g1, {
        logicalId: 'logical-3',
        sessionId: 'logical-1',
        kind: 'group',
        containerId: 'logical-1',
        label: 20,
        revision: 0,
        name: 'Dev',
        color: 'blue',
        childCount: 3,
        logicalTabCount: 3
    });
    assert.deepEqual(g2, {
        logicalId: 'logical-5',
        sessionId: 'logical-1',
        kind: 'group',
        containerId: 'logical-3',
        label: 20,
        revision: 0,
        name: 'Sub',
        color: 'red',
        childCount: 1,
        logicalTabCount: 1
    });
    for (const node of plan.groupNodes) {
        assert.equal('url' in node, false);
        assert.equal('title' in node, false);
        assert.equal(node.kind, 'group');
    }
    assert.deepEqual(plan.tabNodes.map(node => [node.logicalId, node.containerId, node.label]), [
        ['logical-2', 'logical-1', 10],
        ['logical-4', 'logical-3', 10],
        ['logical-6', 'logical-5', 10],
        ['logical-7', 'logical-3', 30],
        ['logical-8', 'logical-1', 30]
    ]);
    for (const node of plan.tabNodes) {
        assert.equal(node.kind, 'tab');
        assert.equal('name' in node, false);
        assert.equal('color' in node, false);
    }
    // Group folder bookmark maps to the group node's logicalId; children keep the parent folder bookmark for the three-way base.
    const groupLink = plan.links.find(link => link.bookmarkId === 'g-1');
    assert.deepEqual(groupLink, {
        bookmarkId: 'g-1',
        logicalId: 'logical-3',
        kind: 'group',
        baseTitle: 'Dev [blue]',
        baseUrl: null,
        baseParentBookmarkId: 'sess',
        lastExportedRevision: 0,
        updatedAt: 123456
    });
    const nestedGroupLink = plan.links.find(link => link.bookmarkId === 'g-2');
    assert.equal(nestedGroupLink.logicalId, 'logical-5');
    assert.equal(nestedGroupLink.kind, 'group');
    assert.equal(nestedGroupLink.baseUrl, null);
    assert.equal(nestedGroupLink.baseParentBookmarkId, 'g-1');
    const deepTabLink = plan.links.find(link => link.bookmarkId === 'deep-tab-0');
    assert.equal(deepTabLink.logicalId, 'logical-6');
    assert.equal(deepTabLink.kind, 'tab');
    assert.equal(deepTabLink.baseTitle, 'Deep tab 0');
    assert.equal(deepTabLink.baseUrl, 'https://deep0.example/');
    assert.equal(deepTabLink.baseParentBookmarkId, 'g-2');
    assert.equal(deepTabLink.lastExportedRevision, 0);
    assert.deepEqual(plan.links.map(link => link.bookmarkId), ['root-tab-0', 'g-1', 'inner-tab-0', 'g-2', 'deep-tab-0', 'inner-tab-1', 'root-tab-1']);
    for (const link of plan.links) {
        assert.notEqual(link.logicalId, link.bookmarkId, 'bookmark IDs are never reused as logical IDs');
        assert.ok(link.logicalId.startsWith('logical-'));
    }
    assert.deepEqual(createUuid.calls, ['logical-1', 'logical-2', 'logical-3', 'logical-4', 'logical-5', 'logical-6', 'logical-7', 'logical-8']);
    assert.equal(validateBookmarkImportPlan(plan), true);
});

test('buildSessionImportPlan uses LABEL_GAP-spaced default labels that leave midpoint room per container', () => {
    requireImporterExports();
    // Handoff Section 6 requires labels spaced by LABEL_GAP (1048576) so fractional/midpoint positions remain available for future inserts, independently of the caller injecting initialLabel.
    assert.equal(importerModule.IMPORT_LABEL_GAP, 1048576, 'export IMPORT_LABEL_GAP matching order-labels.js LABEL_GAP');
    const session = folder('sess-default-labels', 'Default labels session', [
        bookmark('root-tab', 'Root tab', 'https://root.example/'),
        folder('group-1', 'Group [blue]', [
            bookmark('inner-tab-1', 'Inner tab 1', 'https://inner1.example/'),
            bookmark('inner-tab-2', 'Inner tab 2', 'https://inner2.example/')
        ])
    ]);
    // Deliberately omit initialLabel so the DEFAULT parameter is exercised.
    const plan = buildSessionImportPlan(session, { createUuid: createUuidFactory() });
    const rootTab = plan.tabNodes.find(node => node.logicalId === plan.sessionPlan.children[0]);
    const rootGroup = plan.groupNodes.find(node => node.logicalId === plan.sessionPlan.children[1]);
    const rootLabels = [rootTab.label, rootGroup.label];
    const groupLabels = plan.tabNodes
        .filter(node => node.containerId === rootGroup.logicalId)
        .map(node => node.label);
    assert.deepEqual(rootLabels, [1048576, 2097152], 'root container uses default gap-spaced labels');
    assert.deepEqual(groupLabels, [1048576, 2097152], 'group container restarts gap-spaced labels');
    for (const labels of [rootLabels, groupLabels]) {
        const [first, second] = labels;
        assert.equal(second - first, 1048576, 'consecutive labels differ by IMPORT_LABEL_GAP');
        // A new label can be inserted between consecutive labels by midpoint without collision for later rebalancing.
        const midpoint = first + Math.floor((second - first) / 2);
        assert.ok(Number.isSafeInteger(midpoint) && midpoint > first && midpoint < second, 'midpoint room exists between consecutive labels');
    }
    assert.equal(validateBookmarkImportPlan(plan), true);
});

test('buildSessionImportPlan uses parseGroupTitle by default and accepts an injected parser', () => {
    requireImporterExports();
    const session = folder('sess', 'Session', [
        folder('g-1', 'Reading [green]', []),
        folder('g-2', 'Plain group', [])
    ]);
    const defaultPlan = buildSessionImportPlan(session, { createUuid: createUuidFactory(), initialLabel: index => index + 1 });
    assert.deepEqual(defaultPlan.groupNodes.map(node => ({ name: node.name, color: node.color })), [
        { name: 'Reading', color: 'green' },
        { name: 'Plain group', color: 'grey' }
    ]);
    assert.equal(validateBookmarkImportPlan(defaultPlan), true);
    const injectedPlan = buildSessionImportPlan(session, {
        createUuid: createUuidFactory(),
        initialLabel: index => index + 1,
        parseGroupTitle: title => ({ name: `Parsed:${title}`, color: 'purple' })
    });
    assert.deepEqual(injectedPlan.groupNodes.map(node => ({ name: node.name, color: node.color })), [
        { name: 'Parsed:Reading [green]', color: 'purple' },
        { name: 'Parsed:Plain group', color: 'purple' }
    ]);
    assert.equal(validateBookmarkImportPlan(injectedPlan), true);
});

test('buildSessionImportPlan structure is deterministic and independent of UUID values', () => {
    requireImporterExports();
    const session = folder('session-bm', 'Deterministic session', [
        bookmark('t-a', 'Alpha', 'https://alpha.example/'),
        folder('g-a', 'Group A [orange]', [
            bookmark('t-b', 'Beta', 'https://beta.example/'),
            folder('g-b', 'Group B [cyan]', [bookmark('t-c', 'Gamma', 'https://gamma.example/')])
        ]),
        bookmark('t-d', 'Delta', 'https://delta.example/')
    ]);
    const sequential = () => createUuidFactory('seq');
    let reverseCounter = 0;
    const descendingValues = ['zzz-9', 'yyy-8', 'xxx-7', 'www-6', 'vvv-5', 'uuu-4', 'ttt-3', 'sss-2', 'rrr-1'];
    const descending = () => {
        if (reverseCounter >= descendingValues.length) throw new Error('uuid factory exhausted');
        return descendingValues[reverseCounter++];
    };
    const initialLabel = index => (index + 1) * 100;
    const planA = buildSessionImportPlan(session, { createUuid: sequential(), initialLabel });
    const planB = buildSessionImportPlan(session, { createUuid: descending, initialLabel });
    const again = buildSessionImportPlan(session, { createUuid: sequential(), initialLabel });
    assert.deepEqual(again, planA, 'same deterministic UUID source produces identical plan');
    assert.deepEqual(planB.sessionPlan.children.length, planA.sessionPlan.children.length);
    assert.equal(planB.groupNodes.length, planA.groupNodes.length);
    assert.equal(planB.tabNodes.length, planA.tabNodes.length);
    // Normalize logical IDs by first-seen structure order; all other fields must be identical independent of UUID lexical values.
    function normalize(plan) {
        const ids = new Map();
        const SESSION = 'SESSION';
        ids.set(plan.sessionPlan.sessionId, SESSION);
        const normalizeId = value => {
            if (!ids.has(value)) ids.set(value, `L${ids.size - 1}`);
            return ids.get(value);
        };
        const normalizeContainer = value => value === plan.sessionPlan.sessionId ? SESSION : normalizeId(value);
        // Walk arrays in stored order so normalized aliases line up.
        const groupNodes = plan.groupNodes.map(node => ({
            logicalId: normalizeId(node.logicalId),
            sessionId: node.sessionId === plan.sessionPlan.sessionId ? SESSION : normalizeId(node.sessionId),
            kind: node.kind,
            containerId: normalizeContainer(node.containerId),
            label: node.label,
            revision: node.revision,
            name: node.name,
            color: node.color,
            childCount: node.childCount,
            logicalTabCount: node.logicalTabCount
        }));
        const tabNodes = plan.tabNodes.map(node => ({
            logicalId: normalizeId(node.logicalId),
            sessionId: node.sessionId === plan.sessionPlan.sessionId ? SESSION : normalizeId(node.sessionId),
            kind: node.kind,
            containerId: normalizeContainer(node.containerId),
            label: node.label,
            revision: node.revision,
            url: node.url,
            title: node.title
        }));
        const links = plan.links.map(link => ({
            bookmarkId: link.bookmarkId,
            logicalId: normalizeId(link.logicalId),
            kind: link.kind,
            baseTitle: link.baseTitle,
            baseUrl: link.baseUrl,
            baseParentBookmarkId: link.baseParentBookmarkId,
            lastExportedRevision: link.lastExportedRevision,
            updatedAt: link.updatedAt
        }));
        return {
            sessionPlan: {
                sessionId: SESSION,
                bookmarkContainerId: plan.sessionPlan.bookmarkContainerId,
                title: plan.sessionPlan.title,
                rootItemCount: plan.sessionPlan.rootItemCount,
                logicalTabCount: plan.sessionPlan.logicalTabCount,
                children: plan.sessionPlan.children.map(normalizeId)
            },
            groupNodes,
            tabNodes,
            links
        };
    }
    assert.deepEqual(normalize(planB), normalize(planA));
    function firstSeenNormalize(plan) {
        // Links appear in node discovery order, so their first-seen logical IDs define a UUID-independent canonical order.
        const order = new Map();
        let next = 0;
        for (const link of plan.links) if (!order.has(link.logicalId)) order.set(link.logicalId, `N${next++}`);
        order.set(plan.sessionPlan.sessionId, 'SESSION');
        const mapId = value => order.get(value);
        return {
            groups: plan.groupNodes.map(node => [mapId(node.logicalId), mapId(node.containerId), node.label, node.name, node.color, node.childCount, node.logicalTabCount]),
            tabs: plan.tabNodes.map(node => [mapId(node.logicalId), mapId(node.containerId), node.label, node.url, node.title]),
            children: plan.sessionPlan.children.map(mapId),
            links: plan.links.map(link => [link.bookmarkId, mapId(link.logicalId), link.kind, link.baseTitle, link.baseUrl, link.baseParentBookmarkId]),
            linksOrder: plan.links.map(link => link.logicalId)
        };
    }
    const normalizedB = firstSeenNormalize(planB);
    const normalizedA = firstSeenNormalize(planA);
    assert.deepEqual(normalizedB.groups, normalizedA.groups);
    assert.deepEqual(normalizedB.tabs, normalizedA.tabs);
    assert.deepEqual(normalizedB.children, normalizedA.children);
    assert.deepEqual(normalizedB.links, normalizedA.links);
    // Discovery order is still the same bookmark order even though UUID strings sort differently.
    assert.deepEqual(planB.links.map(link => link.bookmarkId), planA.links.map(link => link.bookmarkId));
});

test('validateBookmarkImportPlan rejects duplicate logical IDs, invalid parents, duplicate labels and group cycles', () => {
    requireImporterExports();
    const session = folder('sess', 'Session', [
        bookmark('t-1', 'One', 'https://one.example/'),
        folder('g-1', 'G1 [blue]', [
            bookmark('t-2', 'Two', 'https://two.example/'),
            folder('g-2', 'G2 [red]', [bookmark('t-3', 'Three', 'https://three.example/')])
        ])
    ]);
    const valid = buildSessionImportPlan(session, { createUuid: createUuidFactory(), initialLabel: index => (index + 1) * 10 });
    assert.equal(validateBookmarkImportPlan(valid), true);
    // Labels restart per container, so equal numeric labels in different containers are valid.
    assert.equal(valid.tabNodes[0].label, valid.tabNodes[1].label);

    assert.equal(typeof BookmarkImportValidationError, 'function', 'export BookmarkImportValidationError');
    const expectInvalid = (plan, pattern) => {
        assert.throws(() => validateBookmarkImportPlan(plan), error => {
            assert.ok(error instanceof BookmarkImportValidationError);
            assert.equal(error.code, 'INVALID_BOOKMARK_IMPORT_PLAN');
            assert.ok(Array.isArray(error.errors) && error.errors.length > 0);
            assert.match(error.message, pattern);
            return true;
        });
    };

    const duplicate = structuredClone(valid);
    duplicate.tabNodes[1].logicalId = duplicate.tabNodes[0].logicalId;
    expectInvalid(duplicate, /duplicate/i);

    const duplicateWithSession = structuredClone(valid);
    duplicateWithSession.tabNodes[0].logicalId = duplicateWithSession.sessionPlan.sessionId;
    expectInvalid(duplicateWithSession, /duplicate/i);

    const tabAsParent = structuredClone(valid);
    tabAsParent.tabNodes[0].containerId = tabAsParent.tabNodes[1].logicalId;
    expectInvalid(tabAsParent, /parent container|container/i);

    const unknownParent = structuredClone(valid);
    unknownParent.groupNodes[0].containerId = 'does-not-exist';
    expectInvalid(unknownParent, /parent container|container/i);

    const duplicateLabel = structuredClone(valid);
    duplicateLabel.groupNodes[0].label = duplicateLabel.tabNodes[0].label;
    // Root container has tab t-1 at label 10; g-1 is a root child at label 20. Set both root labels equal to force a collision.
    duplicateLabel.tabNodes[0].label = duplicateLabel.groupNodes[0].label;
    expectInvalid(duplicateLabel, /label/i);

    const twoGroupCycle = structuredClone(valid);
    const groups = twoGroupCycle.groupNodes;
    groups[0].containerId = groups[1].logicalId;
    groups[1].containerId = groups[0].logicalId;
    expectInvalid(twoGroupCycle, /cycle/i);

    const selfCycle = structuredClone(valid);
    selfCycle.groupNodes[0].containerId = selfCycle.groupNodes[0].logicalId;
    expectInvalid(selfCycle, /cycle/i);

    const wrongSession = structuredClone(valid);
    wrongSession.tabNodes[0].sessionId = 'other-session';
    expectInvalid(wrongSession, /session/i);
});

test('collectSessionLinksForShadowContainers derives root and group container mappings from an import plan', () => {
    assert.equal(typeof collectSessionLinksForShadowContainers, 'function', 'export collectSessionLinksForShadowContainers');
    const session = folder('sess-root', 'Session root', [
        bookmark('tab-a', 'A', 'https://a.example/'),
        folder('group-folder', 'Dev [blue]', [
            bookmark('tab-b', 'B', 'https://b.example/'),
            folder('nested-folder', 'Nested [red]', [bookmark('tab-c', 'C', 'https://c.example/')])
        ])
    ]);
    const plan = buildSessionImportPlan(session, { createUuid: createUuidFactory(), now: 777 });
    const derived = collectSessionLinksForShadowContainers(plan, { now: 999 });
    assert.equal(derived.links.length, plan.links.length);
    assert.deepEqual(derived.links, plan.links);
    assert.notEqual(derived.links[0], plan.links[0], 'links are cloned');
    assert.equal(derived.containers.length, 3);
    const sessionContainer = derived.containers.find(container => container.containerId === plan.sessionPlan.sessionId);
    assert.deepEqual(sessionContainer, {
        containerId: plan.sessionPlan.sessionId,
        bookmarkContainerId: 'sess-root',
        baseOrderHash: null,
        status: 'ok',
        updatedAt: 999
    });
    const groupNode = plan.groupNodes.find(node => node.name === 'Dev');
    const groupLink = plan.links.find(link => link.logicalId === groupNode.logicalId);
    assert.equal(groupLink.bookmarkId, 'group-folder');
    const groupContainer = derived.containers.find(container => container.containerId === groupNode.logicalId);
    assert.equal(groupContainer.bookmarkContainerId, 'group-folder');
    assert.equal(groupContainer.status, 'ok');
    assert.equal(groupContainer.baseOrderHash, null);
    const nestedNode = plan.groupNodes.find(node => node.name === 'Nested');
    const nestedLink = plan.links.find(link => link.logicalId === nestedNode.logicalId);
    assert.equal(derived.containers.find(container => container.containerId === nestedNode.logicalId).bookmarkContainerId, nestedLink.bookmarkId);
    assert.equal(derived.containers.find(container => container.containerId === nestedNode.logicalId).bookmarkContainerId, 'nested-folder');
});

test('BookmarkImporter discovers exact/legacy/duplicate roots and imports selected session folders with empty outbox', async () => {
    assert.equal(typeof BookmarkImporter, 'function', 'export BookmarkImporter');
    const simulator = new ChromeBookmarkSimulator();
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const store = new MemoryLogicalDriver();
    const domain = new class ImportOnlyDomain {
        constructor(sharedStore) {
            this.store = sharedStore;
            this.plans = [];
        }

        async runExclusive(fn) {
            return await fn();
        }

        async importBookmarkPlan(plan) {
            this.plans.push(plan);
            const oldNodes = await this.store.getAllByIndex('nodes', 'bySessionId', plan.sessionPlan.sessionId);
            const sessionRecord = {
                sessionId: plan.sessionPlan.sessionId,
                name: plan.sessionPlan.name ?? plan.sessionPlan.title ?? '',
                title: plan.sessionPlan.title ?? '',
                createdAt: 1,
                updatedAt: 1,
                logicalTabCount: plan.sessionPlan.logicalTabCount,
                rootItemCount: plan.sessionPlan.rootItemCount,
                revision: plan.sessionPlan.revision ?? 0
            };
            await this.store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                for (const oldNode of oldNodes) tx.delete('nodes', oldNode.logicalId);
                tx.put('sessions', sessionRecord);
                for (const node of [...plan.groupNodes, ...plan.tabNodes]) tx.put('nodes', structuredClone(node));
            });
            return { sessionId: plan.sessionPlan.sessionId, nodeCount: plan.groupNodes.length + plan.tabNodes.length };
        }
    }(store);
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 4242 });
    // No root yet.
    const missing = await importer.discoverRoot();
    assert.equal(missing.rootId, null);
    assert.deepEqual(missing.candidates, []);
    // Legacy title is found only when no exact current title exists.
    const legacyRoot = await simulator.create({ parentId: '1', title: 'LazyTabs Sessions' });
    const legacyFound = await importer.discoverRoot();
    assert.equal(legacyFound.rootId, legacyRoot.id);
    assert.equal(legacyFound.candidates.length, 1);
    const exactRoot = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const exactFound = await importer.discoverRoot();
    assert.equal(exactFound.rootId, exactRoot.id);
    assert.equal(exactFound.candidates.length, 2, 'both legacy and exact candidates are surfaced');
    const duplicateRoot = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const duplicateFound = await importer.discoverRoot();
    assert.equal(duplicateFound.rootId, exactRoot.id, 'first exact titled root chosen without merging duplicates');
    assert.equal(duplicateFound.candidates.filter(candidate => candidate.title === 'InfiniTabs Sessions').length, 2);
    // Build session folders under the exact root; selected import ignores the legacy root and unselected folders.
    const selectedFolder = await simulator.create({ parentId: exactRoot.id, title: 'Selected session' });
    await simulator.create({ parentId: selectedFolder.id, title: 'Selected tab', url: 'https://selected.example/' });
    const unselectedFolder = await simulator.create({ parentId: exactRoot.id, title: 'Unselected session' });
    await simulator.create({ parentId: unselectedFolder.id, title: 'Unselected tab', url: 'https://unselected.example/' });
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: exactRoot.id, sessionFolderIds: [selectedFolder.id] });
    assert.equal(imported.length, 1);
    assert.equal(imported[0].bookmarkFolderId, selectedFolder.id);
    assert.equal(imported[0].nodeCount, 1);
    assert.equal(domain.plans.length, 1);
    const links = await store.readAll('shadowLinks');
    const containers = await store.readAll('shadowContainers');
    assert.equal(links.length, 1);
    assert.equal(links[0].bookmarkId, (await simulator.getChildren(selectedFolder.id))[0].id);
    assert.equal(containers.length, 1);
    assert.equal(containers[0].containerId, imported[0].sessionId);
    assert.equal(containers[0].bookmarkContainerId, selectedFolder.id);
    assert.ok(/^[0-9a-f]{64}$/.test(containers[0].baseOrderHash));
    assert.equal((await store.readAll('exportOutbox')).length, 0);
    // Restore requires explicit confirmation before reading or replacing anything.
    let confirmationError = null;
    try {
        await importer.restoreSession({ sessionId: imported[0].sessionId, bookmarkFolderId: selectedFolder.id });
    } catch (error) {
        confirmationError = error;
    }
    assert.equal(confirmationError?.code, 'CONFIRMATION_REQUIRED');
    assert.equal(domain.plans.length, 1, 'unconfirmed restore never calls domain import');
    const restored = await importer.restoreSession({ sessionId: imported[0].sessionId, bookmarkFolderId: selectedFolder.id, confirmed: true });
    assert.equal(restored.sessionId, imported[0].sessionId);
    assert.equal(restored.bookmarkFolderId, selectedFolder.id);
    assert.equal(restored.nodeCount, 1);
    assert.equal(domain.plans.length, 2);
    assert.equal(domain.plans[1].sessionPlan.sessionId, imported[0].sessionId);
});

test('restoreSession allowTakeover defers conflicting container deletion until subtree, validation and domain import succeed', async () => {
    const simulator = new ChromeBookmarkSimulator();
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const store = new MemoryLogicalDriver();
    class ImportOnlyDomain {
        constructor(sharedStore) {
            this.store = sharedStore;
            this.plans = [];
        }

        async runExclusive(fn) {
            return await fn();
        }

        async importBookmarkPlan(plan) {
            this.plans.push(plan);
            const oldNodes = await this.store.getAllByIndex('nodes', 'bySessionId', plan.sessionPlan.sessionId);
            const sessionRecord = {
                sessionId: plan.sessionPlan.sessionId,
                name: plan.sessionPlan.name ?? plan.sessionPlan.title ?? '',
                title: plan.sessionPlan.title ?? '',
                createdAt: 1,
                updatedAt: 1,
                logicalTabCount: plan.sessionPlan.logicalTabCount,
                rootItemCount: plan.sessionPlan.rootItemCount,
                revision: plan.sessionPlan.revision ?? 0
            };
            await this.store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                for (const oldNode of oldNodes) tx.delete('nodes', oldNode.logicalId);
                tx.put('sessions', sessionRecord);
                for (const node of [...plan.groupNodes, ...plan.tabNodes]) tx.put('nodes', structuredClone(node));
            });
            return { sessionId: plan.sessionPlan.sessionId, nodeCount: plan.groupNodes.length + plan.tabNodes.length };
        }
    }
    const domain = new ImportOnlyDomain(store);
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 7777 });
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const workFolder = await simulator.create({ parentId: root.id, title: 'Work' });
    await simulator.create({ parentId: workFolder.id, title: 'Work Tab', url: 'https://work.example/' });
    const otherFolder = await simulator.create({ parentId: root.id, title: 'Other' });
    await simulator.create({ parentId: otherFolder.id, title: 'Other Tab', url: 'https://other.example/' });
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    const work = imported.find(entry => entry.bookmarkFolderId === workFolder.id);
    const other = imported.find(entry => entry.bookmarkFolderId === otherFolder.id);
    const containersBefore = structuredClone(await store.readAll('shadowContainers'));
    const linksBefore = structuredClone(await store.readAll('shadowLinks'));
    const otherNodesBefore = structuredClone(await store.getAllByIndex('nodes', 'bySessionId', other.sessionId));
    // Failure while reading the takeover folder subtree must leave the conflicting session mapping intact.
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    gateway.getSubTree = async id => {
        if (id === otherFolder.id) throw new Error('simulated getSubTree failure');
        return originalGetSubTree(id);
    };
    await assert.rejects(
        importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true }),
        /simulated getSubTree failure/
    );
    assert.deepEqual(await store.readAll('shadowContainers'), containersBefore, 'conflicting container mapping untouched after getSubTree failure');
    assert.deepEqual(await store.readAll('shadowLinks'), linksBefore);
    assert.deepEqual(await store.getAllByIndex('nodes', 'bySessionId', other.sessionId), otherNodesBefore);
    gateway.getSubTree = originalGetSubTree;
    // Failure in domain.importBookmarkPlan after plan validation must also leave the conflicting mapping intact.
    const originalImport = domain.importBookmarkPlan.bind(domain);
    let failImport = true;
    domain.importBookmarkPlan = async plan => {
        assert.ok(
            (await store.readAll('shadowContainers')).some(container => container.containerId === other.sessionId),
            'conflicting container mapping is still present while domain.importBookmarkPlan runs'
        );
        if (failImport) {
            failImport = false;
            throw new Error('simulated domain import failure');
        }
        return originalImport(plan);
    };
    await assert.rejects(
        importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true }),
        /simulated domain import failure/
    );
    assert.deepEqual(await store.readAll('shadowContainers'), containersBefore, 'conflicting container mapping untouched after domain import failure');
    assert.deepEqual(await store.readAll('shadowLinks'), linksBefore);
    assert.deepEqual(await store.getAllByIndex('nodes', 'bySessionId', other.sessionId), otherNodesBefore);
    // Once every prerequisite succeeds, the takeover replaces the conflicting mapping.
    const restored = await importer.restoreSession({ sessionId: work.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true });
    assert.equal(restored.bookmarkFolderId, otherFolder.id);
    const containersAfter = await store.readAll('shadowContainers');
    assert.equal(containersAfter.some(container => container.containerId === other.sessionId), false, 'conflicting container mapping removed after successful takeover');
    const workContainer = containersAfter.find(container => container.containerId === work.sessionId);
    assert.equal(workContainer.bookmarkContainerId, otherFolder.id);
});

test('discoverRoot finds legacy InfiniTabs roots under Other Bookmarks and prefers a current-title root in the Bookmarks bar', async () => {
    const simulator = new ChromeBookmarkSimulator();
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const store = new MemoryLogicalDriver();
    const importer = new BookmarkImporter({ gateway, domain: {}, shadowStore: store });
    const otherRoot = await simulator.create({ parentId: '2', title: 'InfiniTabs Sessions' });
    const discoveredInOther = await importer.discoverRoot();
    assert.equal(discoveredInOther.rootId, otherRoot.id, 'legacy Chrome default parent Other Bookmarks must be discovered');
    assert.ok(discoveredInOther.candidates.some(candidate => candidate.id === otherRoot.id && candidate.parentId === '2'));
    const barRoot = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const discoveredBoth = await importer.discoverRoot();
    assert.equal(discoveredBoth.rootId, barRoot.id, 'current root under Bookmarks bar remains preferred when duplicates exist');
    assert.equal(discoveredBoth.candidates.filter(candidate => candidate.title === 'InfiniTabs Sessions').length, 2);

    const legacySimulator = new ChromeBookmarkSimulator();
    const legacyGateway = new BookmarkGateway({ chrome: { bookmarks: legacySimulator } });
    const legacyImporter = new BookmarkImporter({ gateway: legacyGateway, domain: {}, shadowStore: new MemoryLogicalDriver() });
    const legacyOtherRoot = await legacySimulator.create({ parentId: '2', title: 'LazyTabs Sessions' });
    const discoveredLegacy = await legacyImporter.discoverRoot();
    assert.equal(discoveredLegacy.rootId, legacyOtherRoot.id, 'legacy LazyTabs root under Other Bookmarks must be discovered');
});

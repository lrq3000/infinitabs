// CI smoke gate for the large-scale operation-count benchmark.
//
// Runs the parameterized benchmark at N=20,000 and N=80,000 (4x N) with the same
// fixed live-tab count and operation count, then asserts operation counts remain
// bounded and independent of N. No wall-clock duration assertion is used; the node:test
// timeout is only a safety bound. The manual N=1,000,000 run is never invoked here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MAX_BOUNDED_QUERY_LIMIT } from '../helpers/benchmark-store-probe.mjs';

const BENCHMARK_SCRIPT = fileURLToPath(new URL('../benchmark_logical_store.mjs', import.meta.url));
const LIVE_TABS = 20;
const OPERATIONS = 1500;

/** Runs one benchmark process and parses its single-JSON-object stdout. */
class BenchmarkProcessRunner {
    constructor(scriptPath) {
        this.scriptPath = scriptPath;
    }

    run({ n, live, operations, seed = 20261223 }) {
        const args = [
            this.scriptPath,
            '--n', String(n),
            '--live', String(live),
            '--operations', String(operations),
            '--seed', String(seed),
            '--json'
        ];
        const result = spawnSync(process.execPath, args, {
            encoding: 'utf8',
            timeout: 60000,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, `benchmark exit code ${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
        const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
        assert.equal(lines.length, 1, `--json mode must emit exactly one JSON line on stdout; got ${lines.length}`);
        const output = JSON.parse(lines[0]);
        assert.equal(output.parameters.n, n);
        assert.equal(output.parameters.live, live);
        assert.equal(output.parameters.operations, operations);
        assert.equal(output.allInvariantsPassed, true, `benchmark invariants failed: ${JSON.stringify(output.failedInvariants)}`);
        return output;
    }
}

/** Safe growth ratio comparing a 4x-N run against its baseline; equal zeros count as ratio 1. */
const growthRatio = (larger, smaller) => {
    if (smaller === 0) return larger === 0 ? 1 : Number.POSITIVE_INFINITY;
    return larger / smaller;
};

/** Reusable bounded-query assertions for ordinary-operation scenario counters. */
function assertOrdinaryQueriesBounded(label, queryCounters) {
    assert.equal(queryCounters.fullContainerScans, 0, `${label}: full-container scans proxy must be zero`);
    assert.equal(queryCounters.callsExceedingLimitCap, 0, `${label}: no query may exceed the bounded limit cap`);
    assert.ok(queryCounters.maxLimit <= MAX_BOUNDED_QUERY_LIMIT, `${label}: max query limit ${queryCounters.maxLimit} exceeds ${MAX_BOUNDED_QUERY_LIMIT}`);
}

test('large-scale logical-store benchmark keeps per-operation counts bounded across 4x N without 1M CI run', { timeout: 60000 }, () => {
    const runner = new BenchmarkProcessRunner(BENCHMARK_SCRIPT);
    const small = runner.run({ n: 20000, live: LIVE_TABS, operations: OPERATIONS });
    const large = runner.run({ n: 80000, live: LIVE_TABS, operations: OPERATIONS });

    for (const [label, output] of [['N=20000', small], ['N=80000', large]]) {
        assert.equal(output.bookmarkApiCalls, 0, `${label}: benchmark must make zero bookmark API calls`);
        assert.equal(output.scenarios.focusLiveTab.counts.bookmarkApiCalls, 0, `${label}: focus must make zero bookmark calls`);
        assert.equal(output.scenarios.focusLiveTab.counters.queryContainerPage.calls, 0, `${label}: focus must not scan container pages`);
        assert.equal(output.scenarios.focusLiveTab.counters.fullContainerScans, 0, `${label}: focus must not perform full-container iterations`);
        assert.ok(output.scenarios.focusLiveTab.counters.itemsReadOrVisited <= LIVE_TABS, `${label}: focus reads must stay bounded by live tab count`);

        // Scenario 2: metadata update makes zero container-page scans and constant reads.
        const metadata = output.scenarios.metadataUpdate;
        assertOrdinaryQueriesBounded(`${label} metadataUpdate`, metadata.counters.queryContainerPage);
        assert.equal(metadata.metrics.queryContainerPageCalls, 0, `${label}: metadata update must not query container pages`);
        assert.equal(metadata.metrics.queryContainerPageItems, 0, `${label}: metadata update must not fetch container page items`);
        assert.ok(metadata.metrics.averageItemsReadOrVisitedPerOp <= 4, `${label}: metadata reads/op must stay bounded`);
        assert.ok(metadata.metrics.averageStoreCallsPerOp <= 8, `${label}: metadata store calls/op must stay bounded`);
        assert.equal(metadata.metrics.changedNodeWrites, OPERATIONS, `${label}: one final node write per metadata update`);
        assert.equal(metadata.metrics.outboxUpserts, OPERATIONS, `${label}: one coalesced outbox upsert per metadata update`);
        assert.equal(metadata.metrics.directWriteTransactions, OPERATIONS, `${label}: one direct atomic transaction per metadata update`);
        assert.equal(metadata.metrics.journalTransactions, 0, `${label}: no deferred journal transactions`);
        assert.equal(metadata.metrics.materializationTransactions, 0, `${label}: no deferred materialization transactions`);

        // Scenario 3: ordinary createTab + moveNodes stay bounded and outbox-coalesced.
        const ordinary = output.scenarios.ordinaryCreateAndMove;
        assertOrdinaryQueriesBounded(`${label} create`, ordinary.creates.counters.queryContainerPage);
        assertOrdinaryQueriesBounded(`${label} move`, ordinary.moves.counters.queryContainerPage);
        assert.equal(ordinary.combined.fullContainerScans, 0, `${label}: ordinary ops must have zero full-container scans`);
        assert.ok(ordinary.creates.metrics.averageQueryItemsPerOp <= 8, `${label}: create page items/op must stay bounded`);
        assert.ok(ordinary.moves.metrics.averageQueryItemsPerOp <= 8, `${label}: move page items/op must stay bounded`);
        assert.ok(ordinary.combined.averageQueryItemsPerOp <= 8, `${label}: combined ordinary page items/op must stay bounded`);
        assert.equal(ordinary.creates.metrics.relabeledOrUnexpectedNodeWrites, 0, `${label}: anchored creates must not relabel existing nodes`);
        assert.equal(ordinary.creates.metrics.outboxKeysOutsideCreated, 0, `${label}: create outbox rows limited to created IDs`);
        assert.equal(ordinary.creates.metrics.directWriteTransactions, Math.floor(OPERATIONS / 2), `${label}: one direct transaction per anchored create`);
        assert.equal(ordinary.creates.metrics.journalTransactions, 0, `${label}: create writes no journal rows`);
        assert.equal(ordinary.moves.metrics.relabeledOrUnexpectedNodeWrites, 0, `${label}: ordinary moves must not relabel existing nodes`);
        assert.equal(ordinary.moves.metrics.outboxKeysOutsideMovedSet, 0, `${label}: move outbox rows limited to moved IDs`);
        assert.equal(ordinary.moves.metrics.outboxUpsertsPerMove, 1, `${label}: one coalesced outbox upsert row per moved logicalId`);
        assert.equal(ordinary.moves.metrics.outboxPutKeysDistinct, ordinary.moves.metrics.movedNodes, `${label}: one distinct outbox key per move`);
        assert.equal(ordinary.moves.metrics.applyExternalContainerOrderCalls, 0, `${label}: ordinary moves must not invoke external container order apply`);
        assert.equal(ordinary.moves.metrics.moveNoopReceipts, 0, `${label}: all benchmark move operations must execute`);
        assert.equal(ordinary.moves.metrics.directWriteTransactions, Math.ceil(OPERATIONS / 2), `${label}: one direct transaction per move`);
        assert.equal(ordinary.moves.metrics.materializationTransactions, 0, `${label}: move performs no deferred materialization`);

        // Scenario 4: relabel maintenance has zero outbox dirtying / revision increments.
        const relabel = output.scenarios.relabelMaintenance.metrics;
        assert.ok(relabel.relabelEventsTotal > 0, `${label}: repeated midpoint insertion must actually trigger relabel maintenance`);
        assert.equal(relabel.outboxUpserts, OPERATIONS, `${label}: relabel must not add outbox upserts beyond created nodes`);
        assert.equal(relabel.outboxDeletes, 0, `${label}: relabel must not delete outbox rows`);
        assert.equal(relabel.outboxWriteKeysOutsideCreated, 0, `${label}: relabel must not write outbox for existing relabeled nodes`);
        assert.equal(relabel.relabeledExistingNodeWrites, relabel.relabelEventsTotal, `${label}: relabel node writes must match relabelOnly events`);
        assert.equal(relabel.seededOutboxRowsUnchanged, true, `${label}: seeded clean outbox rows must stay byte-identical`);
        assert.equal(relabel.seededNodesRevisionUnchanged, true, `${label}: relabel must not increment existing node revisions`);
        assert.equal(relabel.allRelabelEventsRevisionUnchanged, true, `${label}: every relabelOnly event must keep revision unchanged`);
        assert.equal(relabel.outboxRowDeltaDuringScenario, OPERATIONS, `${label}: only newly created nodes add outbox rows`);
        assert.ok(relabel.maxQueryLimit <= 1000, `${label}: relabel probe queries must respect hardcoded 1000 page cap`);
        assert.equal(relabel.directWriteTransactions, OPERATIONS, `${label}: relabel actions commit one direct transaction each`);
        assert.equal(relabel.journalTransactions, 0, `${label}: relabel writes no deferred journal rows`);
        assert.equal(relabel.materializationTransactions, 0, `${label}: relabel triggers no deferred materialization`);

        // Scenario 5: action-time direct commits resolve only after durable primary records are visible.
        const direct = output.scenarios.directActionCommit.metrics;
        assert.equal(direct.directWriteTransactions, OPERATIONS, `${label}: every action commits one direct atomic write transaction`);
        assert.equal(direct.journalTransactions, 0, `${label}: direct action path never writes opJournal rows`);
        assert.equal(direct.materializationTransactions, 0, `${label}: direct action path has no materialization stage`);
        assert.equal(direct.durableSettled, OPERATIONS, `${label}: every durable barrier settles`);
        assert.equal(direct.materializedSettled, OPERATIONS, `${label}: every materialized compatibility barrier settles`);
        assert.equal(direct.receiptShapeValid, true, `${label}: receipts expose seq/value/durable/materialized shape`);
        assert.equal(direct.strictlyIncreasingSeq, true, `${label}: action sequence strictly increases`);
        assert.equal(direct.immediateReadableCount, OPERATIONS, `${label}: every committed node is readable immediately after resolution`);
        assert.equal(direct.maxOutboxPutsPerTransaction, 1, `${label}: each action writes its coalesced outbox row once`);
        assert.equal(direct.duplicateOutboxKeyTransactions, 0, `${label}: no duplicate outbox key within one action transaction`);
        assert.equal(direct.outboxRowsPersisted, 1, `${label}: repeated edits coalesce to one outbox row`);

        // Scenario 6: outbox rows stay bounded by distinct dirty tabs under direct writes.
        const outbox = output.scenarios.outboxCoalescing.metrics;
        assert.ok(outbox.outboxRowsPersisted <= outbox.distinctLogicalTabs, `${label}: outbox rows must be bounded by distinct dirty tabs`);
        assert.equal(outbox.outboxRowsPersisted, LIVE_TABS, `${label}: one coalesced outbox row per distinct tab`);
        assert.ok(outbox.outboxRowsPersisted < OPERATIONS, `${label}: outbox row count must never be O(operations)`);
        assert.equal(outbox.duplicateOutboxKeyTransactions, 0, `${label}: no transaction may write the same outbox key twice`);
        assert.equal(outbox.maxOutboxPutsPerTransaction, 1, `${label}: each action transaction writes its one outbox row`);
        assert.equal(outbox.outboxUpsertsIssued, OPERATIONS, `${label}: one direct outbox upsert per metadata action`);
        assert.equal(outbox.outboxUpsertsPerOperation, 1, `${label}: outbox upserts stay O(1) per action`);
        assert.equal(outbox.outboxRowsRead, OPERATIONS, `${label}: outbox coalescing reads stay O(1) per action`);
        assert.equal(outbox.directWriteTransactions, OPERATIONS, `${label}: outbox scenario uses one direct transaction per action`);
        assert.equal(outbox.journalTransactions, 0, `${label}: outbox scenario writes no deferred journal rows`);
        assert.equal(outbox.materializationTransactions, 0, `${label}: outbox scenario triggers no deferred materialization`);
        assert.equal(outbox.finalRevisionMismatches, 0, `${label}: final coalesced revisions must equal last edit`);
        assert.equal(outbox.dirtyFlagMismatches, 0, `${label}: final dirty flags must match last edit`);
    }

    // Cross-N operation-count ratios: 4x N must not cause linear growth in per-op work.
    const smallMeta = small.scenarios.metadataUpdate.metrics;
    const largeMeta = large.scenarios.metadataUpdate.metrics;
    const metadataItemsRatio = growthRatio(largeMeta.averageItemsReadOrVisitedPerOp, smallMeta.averageItemsReadOrVisitedPerOp);
    const metadataCallsRatio = growthRatio(largeMeta.averageStoreCallsPerOp, smallMeta.averageStoreCallsPerOp);
    assert.ok(metadataItemsRatio <= 1.5, `metadata items/op grew by ${metadataItemsRatio.toFixed(3)}x across 4x N (must be <=1.5x, linear would be 4x)`);
    assert.ok(metadataCallsRatio <= 1.5, `metadata calls/op grew by ${metadataCallsRatio.toFixed(3)}x across 4x N (must be <=1.5x)`);

    const smallOrdinary = small.scenarios.ordinaryCreateAndMove;
    const largeOrdinary = large.scenarios.ordinaryCreateAndMove;
    const createItemsRatio = growthRatio(
        largeOrdinary.creates.metrics.averageQueryItemsPerOp,
        smallOrdinary.creates.metrics.averageQueryItemsPerOp
    );
    const moveItemsRatio = growthRatio(
        largeOrdinary.moves.metrics.averageQueryItemsPerOp,
        smallOrdinary.moves.metrics.averageQueryItemsPerOp
    );
    const combinedItemsRatio = growthRatio(
        largeOrdinary.combined.averageQueryItemsPerOp,
        smallOrdinary.combined.averageQueryItemsPerOp
    );
    assert.ok(createItemsRatio <= 1.5, `create page items/op grew by ${createItemsRatio.toFixed(3)}x across 4x N`);
    assert.ok(moveItemsRatio <= 1.5, `move page items/op grew by ${moveItemsRatio.toFixed(3)}x across 4x N`);
    assert.ok(combinedItemsRatio <= 1.5, `combined ordinary page items/op grew by ${combinedItemsRatio.toFixed(3)}x across 4x N`);

    // Direct-action scenario is independent of N: one atomic transaction per action at both scales.
    const smallDirect = small.scenarios.directActionCommit.metrics;
    const largeDirect = large.scenarios.directActionCommit.metrics;
    assert.equal(largeDirect.directWriteTransactions, smallDirect.directWriteTransactions, 'direct action transaction count must not depend on N');
    assert.equal(largeDirect.immediateReadableCount, smallDirect.immediateReadableCount);
    assert.equal(largeDirect.outboxRowsPersisted, smallDirect.outboxRowsPersisted);
});

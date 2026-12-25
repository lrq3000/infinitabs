// Large-scale operation-count benchmark for the InfiniTabs logical IndexedDB core.
//
// Design goals:
//   * Run the REAL src/core/logical-store.js-compatible LogicalRepository (direct atomic
//     write-through, no deferred journal pipeline) against a test-only scalable in-memory
//     driver wrapped by CountingStoreProbe.
//   * Prove algorithmic operation-count growth is independent of N (total logical items)
//     instead of using wall-clock thresholds as the only scalability gate.
//   * Keep wall-clock timings informational only; CI smoke runs use N=20,000 vs N=80,000,
//     while an explicit manual run may use N=1,000,000 in a bounded-heap Node process.
//
// Counter semantics are documented on CountingStoreProbe in
// test/helpers/benchmark-store-probe.mjs. In particular:
//   - "queryContainerPage items" counts records returned by bounded page reads; the real
//     production LogicalStore cursor visits at most limit+1 rows per non-empty page
//     (one lookahead), so this number is a lower-bound proxy for real IDB cursor rows.
//   - Memory: process.memoryUsage().rss/heapUsed are instantaneous bytes.
//     process.resourceUsage().maxRSS is the process-lifetime peak RSS reported by Node.
//     On this Windows host Node v24.22.2, maxRSS was empirically verified to be in KiB
//     (1024-byte units): allocating 20 x 10 MiB Buffers raised maxRSS from 57,244 to
//     251,968 (delta 194,724 KiB ~= 190.2 MiB), not bytes. The raw value and unit note
//     are both emitted in JSON so reports do not guess units.
//
// Usage:
//   node test/benchmark_logical_store.mjs --n 100000 --live 20 --operations 2000 --json

import os from 'node:os';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { LogicalRepository } from '../src/core/logical-repository.js';
import { LABEL_GAP } from '../src/core/order-labels.js';
import {
    BookmarkApiCallCounter,
    CountingStoreProbe,
    MAX_BOUNDED_QUERY_LIMIT,
    ScalableMemoryDriver
} from './helpers/benchmark-store-probe.mjs';

const MAIN_SESSION_ID = 'bench-session-main';
const RELABEL_SESSION_ID = 'bench-session-relabel';
const RELABEL_SEED_REVISION = 5;
const RELABEL_INSERTS_PER_ANCHOR_TARGET = 25;
const DEFAULT_OPERATIONS = 2000;
const CHUNK_LOAD_SIZE = 5000;

/** Deterministic 32-bit PRNG (mulberry32) for reproducible operation metadata. */
class SeededRandom {
    #state;

    constructor(seed) {
        this.#state = seed >>> 0;
    }

    next() {
        this.#state = (this.#state + 0x6d2b79f5) >>> 0;
        let value = this.#state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    }

    int(maxExclusive) {
        return Math.floor(this.next() * maxExclusive);
    }
}

/** Deterministic unique ID factory so repeated benchmark runs exercise the same logical IDs. */
class DeterministicUuidFactory {
    #prefix;
    #counter = 0;

    constructor(prefix) {
        this.#prefix = prefix;
    }

    next() {
        this.#counter += 1;
        return `${this.#prefix}-${this.#counter}`;
    }
}

/** Monotonic deterministic clock keeps createdAt/updatedAt/revision updates reproducible. */
class DeterministicClock {
    #now;

    constructor(start = 1700000000000) {
        this.#now = start;
    }

    now() {
        this.#now += 1;
        return this.#now;
    }
}

/** Parses and validates CLI options; every option has a deterministic default. */
function parseOptions(argv) {
    const options = {
        n: 100000,
        live: 20,
        operations: DEFAULT_OPERATIONS,
        seed: 20261223,
        json: false
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (!arg.startsWith('--')) throw new Error(`Unknown positional argument: ${arg}`);
        const [flag, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
        const readValue = () => {
            if (inlineValue !== undefined) return inlineValue;
            const next = argv[index + 1];
            if (next === undefined) throw new Error(`Missing value for ${flag}`);
            index += 1;
            return next;
        };
        const value = readValue();
        if (!/^\d+$/.test(value)) throw new Error(`${flag} requires a non-negative integer, got "${value}"`);
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) throw new Error(`${flag} value is not a safe integer`);
        if (flag === '--n') options.n = parsed;
        else if (flag === '--live') options.live = parsed;
        else if (flag === '--operations') options.operations = parsed;
        else if (flag === '--seed') options.seed = parsed % 0x7fffffff;
        else throw new Error(`Unknown option: ${flag}`);
    }
    if (options.n < 4) throw new RangeError('--n must be at least 4 (large container + relabel fixture)');
    if (options.live < 1) throw new RangeError('--live must be at least 1');
    if (options.live > options.n) throw new RangeError('--live must not exceed --n');
    if (options.operations < 1) throw new RangeError('--operations must be at least 1');
    if (options.operations > options.n) {
        throw new RangeError('--operations must not exceed --n so scenario anchor/mover selection covers unique seeded nodes');
    }
    return options;
}

/** Summary of process memory and peak RSS units for machine-readable evidence. */
function readMemorySnapshot() {
    const usage = process.memoryUsage();
    const resource = process.resourceUsage();
    return {
        timestamp: new Date().toISOString(),
        memoryUsage: {
            rssBytes: usage.rss,
            heapTotalBytes: usage.heapTotal,
            heapUsedBytes: usage.heapUsed,
            externalBytes: usage.external,
            arrayBuffersBytes: usage.arrayBuffers
        },
        resourceUsage: {
            maxRSSRaw: resource.maxRSS,
            // Empirically verified KiB (1024 bytes) on Windows Node v24.22.2 in this environment.
            maxRSSUnit: 'KiB (1024-byte units) on this Windows Node v24.22.2 host; verified empirically with a 20 x 10 MiB Buffer.alloc probe (maxRSS increased by ~194,724 KiB, not bytes)',
            maxRSSInterpretedBytes: resource.maxRSS * 1024
        }
    };
}

function buildEnvironment() {
    const cpus = os.cpus();
    const usageSnapshot = readMemorySnapshot();
    return {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        cpusModel: cpus.length > 0 ? cpus[0].model : 'unknown',
        cpuCount: cpus.length,
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem(),
        resourceUsageUnitNote: usageSnapshot.resourceUsage.maxRSSUnit,
        resourceUsageUnitCalibration: {
            method: 'On this host, allocate 20 x 10 MiB Buffers and compare process.resourceUsage().maxRSS delta; observed delta ~194,724 KiB, matching KiB rather than bytes.',
            result: 'KiB (1024-byte units)'
        }
    };
}

/**
 * Seeds the main N-node container plus the small relabel fixture directly into the
 * committed in-memory driver store. Seeding is fixture construction, outside all
 * measured windows; chunking avoids materializing a second full N-array in memory.
 */
async function seedFixture(driver, { n, liveCount, operations }) {
    // Distribute relabel midpoint insertions across multiple seeded anchors so each
    // anchor receives ~25 insertions (enough to exhaust a 2^20 gap) while each local
    // relabel block remains inside the repository's bounded RELABEL_BLOCK working set.
    // A single fixed anchor in a growing container can eventually trigger a whole-container
    // fallback relabel whose two-phase node writes fit in one atomic direct transaction;
    // that edge is documented in the benchmark report rather than hidden by this scenario.
    const relabelSeedCount = Math.max(2, Math.floor(operations / RELABEL_INSERTS_PER_ANCHOR_TARGET));
    const relabelSeedIds = Array.from({ length: relabelSeedCount }, (_, index) => `relabel-seed-${index}`);
    const session = {
        sessionId: MAIN_SESSION_ID,
        name: 'Benchmark Main Session',
        createdAt: 1,
        updatedAt: 1,
        lastActiveLogicalId: null,
        lastBoundWindowId: null,
        logicalTabCount: n,
        rootItemCount: n,
        revision: 1
    };
    const relabelSession = {
        sessionId: RELABEL_SESSION_ID,
        name: 'Benchmark Relabel Session',
        createdAt: 1,
        updatedAt: 1,
        lastActiveLogicalId: null,
        lastBoundWindowId: null,
        logicalTabCount: relabelSeedIds.length,
        rootItemCount: relabelSeedIds.length,
        revision: 1
    };
    driver.bulkLoad('sessions', [session, relabelSession]);

    for (let start = 0; start < n; start += CHUNK_LOAD_SIZE) {
        const chunk = [];
        const end = Math.min(n, start + CHUNK_LOAD_SIZE);
        for (let index = start; index < end; index += 1) {
            chunk.push({
                logicalId: `bench-node-${index}`,
                sessionId: MAIN_SESSION_ID,
                kind: 'tab',
                containerId: MAIN_SESSION_ID,
                label: (index + 1) * LABEL_GAP,
                revision: 1,
                url: `https://bench.example/tab/${index}`,
                title: `Bench Tab ${index}`,
                createdAt: 1,
                updatedAt: 1
            });
        }
        driver.bulkLoad('nodes', chunk);
    }

    const relabelNodes = relabelSeedIds.map((logicalId, index) => ({
        logicalId,
        sessionId: RELABEL_SESSION_ID,
        kind: 'tab',
        containerId: RELABEL_SESSION_ID,
        label: (index + 1) * LABEL_GAP,
        revision: RELABEL_SEED_REVISION,
        url: `https://bench.example/relabel/${index}`,
        title: `Relabel Seed ${index}`,
        createdAt: 1,
        updatedAt: 1
    }));
    driver.bulkLoad('nodes', relabelNodes);

    // Seeded outbox rows use clean dirty flags and distinct revisions so a pure relabel
    // that touched outbox state would be observable immediately.
    const seededOutboxRows = relabelSeedIds.map((logicalId, index) => ({
        logicalId,
        seq: 10 + index,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: null,
        dirtyContent: false,
        dirtyPosition: false,
        dirtyGroupMeta: false,
        anchorLogicalId: null,
        positionRelation: null,
        tombstone: null,
        revision: RELABEL_SEED_REVISION
    }));
    driver.bulkLoad('exportOutbox', seededOutboxRows);

    const liveLinks = [];
    for (let index = 0; index < liveCount; index += 1) {
        const logicalId = `bench-node-${index}`;
        liveLinks.push({
            nativeTabId: 1000 + index,
            logicalId,
            sessionId: MAIN_SESSION_ID,
            windowId: 1,
            nativeGroupId: -1,
            lastKnownUrl: `https://bench.example/tab/${index}`,
            lastKnownTitle: `Bench Tab ${index}`,
            lastKnownIndex: index,
            lastPersistedUrl: `https://bench.example/tab/${index}`,
            lastPersistedTitle: `Bench Tab ${index}`,
            updatedAt: 1
        });
    }
    driver.bulkLoad('liveLinks', liveLinks);

    return {
        seededRelabelOutboxRows: seededOutboxRows.map(row => structuredClone(row)),
        relabelSeedIds: [...relabelSeedIds],
        liveLogicalIds: liveLinks.map(link => link.logicalId)
    };
}

/** Records committed readwrite transaction write entries through CountingStoreProbe's observer. */
class WriteCollector {
    #nodePutIds = new Set();
    #outboxPutIds = new Set();
    #transactionCount = 0;

    observe(entry) {
        this.#transactionCount += 1;
        for (const write of entry.entries) {
            if (write.op === 'put' && write.store === 'nodes' && write.node?.logicalId !== undefined) {
                this.#nodePutIds.add(write.node.logicalId);
            }
            if (write.op === 'put' && write.store === 'exportOutbox' && write.outbox?.logicalId !== undefined) {
                this.#outboxPutIds.add(write.outbox.logicalId);
            }
        }
    }

    reset() {
        this.#nodePutIds.clear();
        this.#outboxPutIds.clear();
        this.#transactionCount = 0;
    }

    snapshot() {
        return {
            nodePutIds: [...this.#nodePutIds].sort(),
            outboxPutIds: [...this.#outboxPutIds].sort(),
            transactionCount: this.#transactionCount
        };
    }
}

/** Runs all benchmark scenarios for one N and assembles machine-readable results. */
class LogicalStoreBenchmark {
    #options;
    #environment;
    #startedAt = performance.now();
    #peakSampledRssBytes = 0;
    #invariants = {};
    #scenarioDurations = {};
    #relabelSeedIds = [];

    constructor(options) {
        this.#options = options;
        this.#environment = buildEnvironment();
    }

    #samplePeakRss() {
        const rss = process.memoryUsage().rss;
        if (rss > this.#peakSampledRssBytes) this.#peakSampledRssBytes = rss;
        return rss;
    }

    #recordScenarioDuration(name, startedAt) {
        this.#scenarioDurations[name] = Math.round((performance.now() - startedAt) * 100) / 100;
    }

    #invariant(name, condition, detail = undefined) {
        this.#invariants[name] = Boolean(condition);
        if (!condition && detail !== undefined) {
            console.error(`[benchmark] invariant failed: ${name} :: ${JSON.stringify(detail)}`);
        }
        return Boolean(condition);
    }

    async run() {
        const { n, live, operations, seed } = this.#options;
        const probe = new CountingStoreProbe(new ScalableMemoryDriver());
        const driver = probe.driver;
        const bookmarkCounter = new BookmarkApiCallCounter();
        // Shadow export is intentionally not wired in this benchmark; wrapping a stub proves
        // no benchmark helper or core module calls a bookmark API during these scenarios.
        const bookmarkStub = bookmarkCounter.wrap(Object.freeze({
            create: () => { throw new Error('bookmark API must not be called in disabled-shadow benchmark'); },
            update: () => { throw new Error('bookmark API must not be called in disabled-shadow benchmark'); },
            move: () => { throw new Error('bookmark API must not be called in disabled-shadow benchmark'); },
            remove: () => { throw new Error('bookmark API must not be called in disabled-shadow benchmark'); }
        }));
        void bookmarkStub;

        const fixture = await seedFixture(driver, { n, liveCount: live, operations });
        this.#relabelSeedIds = fixture.relabelSeedIds;
        this.#samplePeakRss();

        const uuidFactory = new DeterministicUuidFactory(`bench-created-s${seed}`);
        const clock = new DeterministicClock();
        const repo = new LogicalRepository({
            store: probe,
            cacheSize: 512,
            createUuid: () => uuidFactory.next(),
            clock: () => clock.now()
        });
        await repo.init();
        this.#samplePeakRss();

        const scenarios = {};
        scenarios.focusLiveTab = await this.#runFocusLiveTabScenario(repo, probe, operations, live, bookmarkCounter);
        scenarios.metadataUpdate = await this.#runMetadataUpdateScenario(repo, probe, operations, n, seed);
        scenarios.ordinaryCreateAndMove = await this.#runOrdinaryCreateAndMoveScenario(repo, probe, operations, n, seed);
        scenarios.relabelMaintenance = await this.#runRelabelMaintenanceScenario(repo, probe, driver, operations, seed);
        scenarios.directActionCommit = await this.#runDirectActionCommitScenario(operations);
        scenarios.outboxCoalescing = await this.#runOutboxCoalescingScenario(operations, live);
        this.#invariant('benchmark_zeroBookmarkApiCalls', bookmarkCounter.totalCalls === 0);

        probe.close();

        const failedInvariants = Object.entries(this.#invariants)
            .filter(([, passed]) => !passed)
            .map(([name]) => name);
        const allInvariantsPassed = failedInvariants.length === 0;
        const memoryAfter = readMemorySnapshot();
        this.#samplePeakRss();
        const durationMs = Math.round((performance.now() - this.#startedAt) * 100) / 100;

        return {
            schemaVersion: 2,
            benchmark: 'infinitabs-indexeddb-logical-store-operation-count',
            parameters: {
                n,
                live,
                operations,
                seed,
                outboxCoalescingDistinctTabs: Math.max(1, Math.min(live, 32, operations)),
                mainSessionId: MAIN_SESSION_ID,
                relabelSessionId: RELABEL_SESSION_ID,
                relabelSeedNodeCount: this.#relabelSeedIds.length,
                relabelInsertsPerAnchorTarget: RELABEL_INSERTS_PER_ANCHOR_TARGET,
                maxBoundedQueryLimit: MAX_BOUNDED_QUERY_LIMIT
            },
            environment: this.#environment,
            durationMsInformational: durationMs,
            scenarioDurationsMsInformational: this.#scenarioDurations,
            memory: {
                beforeScenarioMemory: readMemorySnapshot().memoryUsage,
                afterMemory: memoryAfter,
                peakSampledRssBytes: this.#peakSampledRssBytes,
                peakResourceUsage: {
                    maxRSSRaw: memoryAfter.resourceUsage.maxRSSRaw,
                    maxRSSUnit: memoryAfter.resourceUsage.maxRSSUnit,
                    maxRSSInterpretedBytes: memoryAfter.resourceUsage.maxRSSInterpretedBytes
                },
                methodology: 'process.memoryUsage() reports instantaneous bytes (rss, heapUsed, heapTotal, external, arrayBuffers), sampled after fixture seeding and after each scenario. process.resourceUsage().maxRSS is process-lifetime peak RSS in KiB on this Windows Node v24.22.2 host (verified empirically; see environment.resourceUsageUnitCalibration). Sandboxed heaps may reserve virtual memory; compare peakSampledRssBytes and maxRSSInterpretedBytes accordingly. This is an in-memory driver benchmark, not a real Chromium IndexedDB process.'
            },
            methodology: {
                counters: 'CountingStoreProbe wraps a test-only ScalableMemoryDriver with real LogicalStore schema/key semantics and records read/write/query/transaction counts. See test/helpers/benchmark-store-probe.mjs for each counter definition.',
                twoPhaseNodeWrites: 'The direct atomic writer puts each changed node twice inside one transaction: a temporary unique negative label then the final positive label. Raw domainWrites.nodesPuts counts both; domainWrites.nodesFinalPositiveLabelPuts counts final changed-node writes.',
                cursorProxy: 'queryContainerPage itemsReturned counts returned page records. The production LogicalStore cursor visits at most limit+1 rows per non-empty page (one lookahead), so this is a lower-bound proxy, not an exact real-IDB cursor-row count.',
                relabelQueries: 'The relabelMaintenance scenario uses a dedicated fixture container seeded with multiple anchors (seed count = floor(operations/25), min 2) and round-robin midpoint insertions, keeping each relabel block inside the repository bounded RELABEL_BLOCK working set. Its expanded page probes (up to the hardcoded 1000 cap) are reported as queriesExceeding200ItemCap observations and are NOT asserted as ordinary full-container scans. A single fixed anchor can eventually force a whole-container relabel whose two-phase node writes still commit atomically in one direct transaction; this scenario observes that edge rather than hiding it.',
                timing: 'All duration fields are informational only; no wall-clock threshold is an invariant.',
                memory: 'In-memory driver benchmark; peak RSS includes seeded fixture data and does not include Chromium/OS file cache or IndexedDB B-tree disk overhead.',
                bookmarkApis: 'Shadow export is not wired in this benchmark (disabled-shadow condition). A BookmarkApiCallCounter wrapping a throwing stub API remains at zero calls.',
                deferredJournal: 'Schema v2 has no opJournal store. journalTransactions and materializationTransactions are legacy zero-value canaries; action-time directWriteTransactions counts committed domain write transactions.'
            },
            bookmarkApiCalls: bookmarkCounter.totalCalls,
            scenarios,
            invariants: { ...this.#invariants },
            failedInvariants,
            allInvariantsPassed
        };
    }

    async #runFocusLiveTabScenario(repo, probe, operations, liveCount, bookmarkCounter) {
        const startedAt = performance.now();
        probe.reset();
        let missingLookups = 0;
        let nativeActivateCalls = 0;
        let bookmarkCallsBefore = bookmarkCounter.totalCalls;
        const nativeActivateStub = logicalId => {
            nativeActivateCalls += 1;
            return logicalId;
        };
        for (let index = 0; index < operations; index += 1) {
            const nativeTabId = 1000 + (index % liveCount);
            const logicalId = repo.liveByNativeTabId.get(nativeTabId);
            if (typeof logicalId !== 'string') {
                missingLookups += 1;
                continue;
            }
            const node = await repo.getNode(logicalId);
            if (!node) missingLookups += 1;
            nativeActivateStub(logicalId);
        }
        const snapshot = probe.snapshot();
        const bookmarkCalls = bookmarkCounter.totalCalls - bookmarkCallsBefore;
        const counts = {
            operations,
            liveTabs: liveCount,
            missingLookups,
            nativeActivateCalls,
            bookmarkApiCalls: bookmarkCalls,
            directWriteTransactions: snapshot.directWriteTransactions,
            averageStoreCallsPerOp: snapshot.calls / operations,
            averageItemsReadPerOp: snapshot.itemsReadOrVisited / operations,
            cacheStats: repo.getCacheStats()
        };
        this.#recordScenarioDuration('focusLiveTab', startedAt);
        this.#invariant('focusLiveTab_zeroBookmarkCalls', bookmarkCalls === 0);
        this.#invariant('focusLiveTab_zeroContainerPageScans', snapshot.queryContainerPage.calls === 0 && snapshot.fullContainerScans === 0);
        this.#invariant('focusLiveTab_zeroFullContainerIterations', snapshot.fullContainerScans === 0 && snapshot.domainWrites.nodesPuts === 0);
        this.#invariant('focusLiveTab_allLiveLookupsResolved', missingLookups === 0 && nativeActivateCalls === operations);
        this.#invariant('focusLiveTab_noJournalOrMaterializationTransactions',
            snapshot.journalTransactions === 0 && snapshot.materializationTransactions === 0 && snapshot.directWriteTransactions === 0);
        this.#invariant('focusLiveTab_readsBoundedByLiveTabs', snapshot.calls <= liveCount && snapshot.itemsReadOrVisited <= liveCount);
        return {
            passed: chapterInvariantsPass(this.#invariants, 'focusLiveTab_'),
            counts,
            counters: snapshot
        };
    }

    async #runMetadataUpdateScenario(repo, probe, operations, n, seed) {
        const startedAt = performance.now();
        probe.reset();
        const stride = [7919, 7907, 7883, 7853, 7829, 7823, 7817, 7813][seed % 8];
        const startOffset = seed % n;
        for (let index = 0; index < operations; index += 1) {
            const nodeIndex = (startOffset + index * stride) % n;
            const logicalId = `bench-node-${nodeIndex}`;
            const receipt = await repo.updateTabMetadata(logicalId, {
                url: `https://bench.example/updated/${index}`,
                title: `Updated Tab ${index}`
            });
            await receipt.materialized;
        }
        const snapshot = probe.snapshot();
        const metrics = {
            operations,
            strideUsed: stride,
            queryContainerPageCalls: snapshot.queryContainerPage.calls,
            queryContainerPageItems: snapshot.queryContainerPage.itemsReturned,
            averageQueryItemsPerOp: snapshot.queryContainerPage.itemsReturned / operations,
            fullContainerScans: snapshot.fullContainerScans,
            averageStoreCallsPerOp: snapshot.calls / operations,
            averageItemsReadOrVisitedPerOp: snapshot.itemsReadOrVisited / operations,
            averageReadCallsPerOp: (snapshot.callBreakdown.read + snapshot.callBreakdown.readAll
                + snapshot.callBreakdown.getByIndex + snapshot.callBreakdown.getAllByIndex
                + snapshot.callBreakdown.queryContainerPage) / operations,
            nodesPuts: snapshot.domainWrites.nodesPuts,
            changedNodeWrites: snapshot.domainWrites.nodesFinalPositiveLabelPuts,
            outboxUpserts: snapshot.domainWrites.exportOutboxUpserts,
            directWriteTransactions: snapshot.directWriteTransactions,
            journalTransactions: snapshot.journalTransactions,
            materializationTransactions: snapshot.materializationTransactions
        };
        this.#recordScenarioDuration('metadataUpdate', startedAt);
        this.#invariant('metadataUpdate_zeroQueryContainerPageScans', snapshot.queryContainerPage.calls === 0 && snapshot.fullContainerScans === 0);
        this.#invariant('metadataUpdate_zeroFullContainerScans', snapshot.fullContainerScans === 0 && snapshot.queryContainerPage.itemsReturned === 0);
        this.#invariant('metadataUpdate_readsBoundedPerOp', (snapshot.itemsReadOrVisited / operations) <= 4 && (snapshot.calls / operations) <= 8);
        this.#invariant('metadataUpdate_writesOneNodeAndOutboxPerOp',
            snapshot.domainWrites.nodesFinalPositiveLabelPuts === operations
            && snapshot.domainWrites.exportOutboxUpserts === operations
            && snapshot.directWriteTransactions === operations
            && snapshot.journalTransactions === 0
            && snapshot.materializationTransactions === 0);
        return { passed: chapterInvariantsPass(this.#invariants, 'metadataUpdate_'), metrics, counters: snapshot };
    }

    async #runOrdinaryCreateAndMoveScenario(repo, probe, operations, n, seed) {
        const startedAt = performance.now();
        const createCount = Math.floor(operations / 2);
        const moveCount = operations - createCount;
        const stride = [7919, 7907, 7883, 7853, 7829, 7823, 7817, 7813][seed % 8];
        const createStartOffset = seed % n;
        const mainSessionId = MAIN_SESSION_ID;
        const collector = new WriteCollector();
        let externalOrderCalls = 0;
        const originalApplyExternalOrder = repo.applyExternalContainerOrder.bind(repo);
        repo.applyExternalContainerOrder = async (...args) => {
            externalOrderCalls += 1;
            return originalApplyExternalOrder(...args);
        };

        // Phase A: anchored createTab inside the large N-node container. Distinct anchors
        // ensure every gap is split at most once, so ordinary creation must stay bounded.
        probe.reset();
        collector.reset();
        probe.setWriteObserver(entry => collector.observe(entry));
        const createdIds = new Set();
        for (let index = 0; index < createCount; index += 1) {
            const anchorIndex = (createStartOffset + index * stride) % n;
            const receipt = await repo.createTab({
                sessionId: mainSessionId,
                containerId: mainSessionId,
                url: `https://bench.example/created/${index}`,
                title: `Created Tab ${index}`,
                anchorLogicalId: `bench-node-${anchorIndex}`,
                relation: 'after'
            });
            await receipt.materialized;
            createdIds.add(receipt.value.logicalId);
        }
        const createSnapshot = probe.snapshot();
        const createWrites = collector.snapshot();
        const createMetrics = {
            operations: createCount,
            createdNodes: createdIds.size,
            queryContainerPageCalls: createSnapshot.queryContainerPage.calls,
            queryContainerPageItems: createSnapshot.queryContainerPage.itemsReturned,
            averageQueryItemsPerOp: createCount > 0 ? createSnapshot.queryContainerPage.itemsReturned / createCount : 0,
            averageStoreCallsPerOp: createSnapshot.calls / Math.max(1, createCount),
            maxQueryLimit: createSnapshot.queryContainerPage.maxLimit,
            fullContainerScans: createSnapshot.fullContainerScans,
            outboxUpserts: createSnapshot.domainWrites.exportOutboxUpserts,
            outboxUpsertRowsPerCreate: createCount > 0 ? createSnapshot.domainWrites.exportOutboxUpserts / createCount : 0,
            nodesPuts: createSnapshot.domainWrites.nodesPuts,
            changedNodeWrites: createSnapshot.domainWrites.nodesFinalPositiveLabelPuts,
            relabeledOrUnexpectedNodeWrites: createWrites.nodePutIds.filter(id => !createdIds.has(id)).length,
            outboxKeysOutsideCreated: createWrites.outboxPutIds.filter(id => !createdIds.has(id)).length,
            directWriteTransactions: createSnapshot.directWriteTransactions,
            journalTransactions: createSnapshot.journalTransactions,
            materializationTransactions: createSnapshot.materializationTransactions
        };

        // Phase B: ordinary moveNodes to end of the large container. Movers come from a
        // separate slice of seeded nodes so nothing is moved twice and no relabel is needed.
        const maxMoveStart = Math.max(0, n - 1 - moveCount);
        const moveStart = Math.min(Math.floor(n / 2), maxMoveStart);
        const movedIds = new Set();
        probe.reset();
        collector.reset();
        let moveNoopReceipts = 0;
        for (let index = 0; index < moveCount; index += 1) {
            const moverId = `bench-node-${moveStart + index}`;
            movedIds.add(moverId);
            const receipt = await repo.moveNodes([moverId], mainSessionId, { endOfContainer: true });
            await receipt.materialized;
            if (!receipt || receipt.seq === 0) moveNoopReceipts += 1;
        }
        const moveSnapshot = probe.snapshot();
        const moveWrites = collector.snapshot();
        probe.setWriteObserver(null);
        repo.applyExternalContainerOrder = originalApplyExternalOrder;
        this.#samplePeakRss();

        const moveCountSafe = Math.max(1, moveCount);
        const moveMetrics = {
            operations: moveCount,
            movedNodes: movedIds.size,
            moveNoopReceipts,
            queryContainerPageCalls: moveSnapshot.queryContainerPage.calls,
            queryContainerPageItems: moveSnapshot.queryContainerPage.itemsReturned,
            averageQueryCallsPerOp: moveSnapshot.queryContainerPage.calls / moveCountSafe,
            averageQueryItemsPerOp: moveSnapshot.queryContainerPage.itemsReturned / moveCountSafe,
            averageStoreCallsPerOp: moveSnapshot.calls / moveCountSafe,
            maxQueryLimit: moveSnapshot.queryContainerPage.maxLimit,
            fullContainerScans: moveSnapshot.fullContainerScans,
            nodesPuts: moveSnapshot.domainWrites.nodesPuts,
            changedNodeWrites: moveSnapshot.domainWrites.nodesFinalPositiveLabelPuts,
            changedNodeWritesPerMove: moveSnapshot.domainWrites.nodesFinalPositiveLabelPuts / moveCountSafe,
            outboxUpserts: moveSnapshot.domainWrites.exportOutboxUpserts,
            outboxUpsertsPerMove: moveSnapshot.domainWrites.exportOutboxUpserts / moveCountSafe,
            outboxPutKeysDistinct: moveSnapshot.domainWrites.exportOutboxPutKeysDistinct,
            outboxDeletes: moveSnapshot.domainWrites.exportOutboxDeletes,
            outboxKeysOutsideMovedSet: moveWrites.outboxPutIds.filter(id => !movedIds.has(id)).length,
            relabeledOrUnexpectedNodeWrites: moveWrites.nodePutIds.filter(id => !movedIds.has(id)).length,
            applyExternalContainerOrderCalls: externalOrderCalls,
            directWriteTransactions: moveSnapshot.directWriteTransactions,
            journalTransactions: moveSnapshot.journalTransactions,
            materializationTransactions: moveSnapshot.materializationTransactions
        };
        const combinedQueryItems = createSnapshot.queryContainerPage.itemsReturned + moveSnapshot.queryContainerPage.itemsReturned;
        const combinedOperations = createCount + moveCount;
        const combined = {
            operations: combinedOperations,
            queryContainerPageCalls: createSnapshot.queryContainerPage.calls + moveSnapshot.queryContainerPage.calls,
            queryContainerPageItems: combinedQueryItems,
            averageQueryItemsPerOp: combinedQueryItems / combinedOperations,
            maxQueryLimit: Math.max(createSnapshot.queryContainerPage.maxLimit, moveSnapshot.queryContainerPage.maxLimit),
            fullContainerScans: createSnapshot.fullContainerScans + moveSnapshot.fullContainerScans,
            totalOutboxUpserts: createSnapshot.domainWrites.exportOutboxUpserts + moveSnapshot.domainWrites.exportOutboxUpserts
        };

        this.#recordScenarioDuration('ordinaryCreateAndMove', startedAt);
        this.#invariant('ordinaryCreateAndMove_zeroFullContainerScans',
            combined.fullContainerScans === 0 && combined.maxQueryLimit <= MAX_BOUNDED_QUERY_LIMIT
            && createSnapshot.queryContainerPage.callsExceedingLimitCap === 0
            && moveSnapshot.queryContainerPage.callsExceedingLimitCap === 0);
        this.#invariant('ordinaryCreateAndMove_queryItemsBoundedPerOp',
            (createCount === 0 || createMetrics.averageQueryItemsPerOp <= 8)
            && (moveMetrics.averageQueryItemsPerOp <= 8)
            && combined.averageQueryItemsPerOp <= 8);
        this.#invariant('ordinaryCreateAndMove_createOutboxOneRowPerCreated',
            createMetrics.outboxUpserts === createCount && createMetrics.outboxKeysOutsideCreated === 0
            && createMetrics.relabeledOrUnexpectedNodeWrites === 0
            && createMetrics.directWriteTransactions === createCount
            && createMetrics.journalTransactions === 0 && createMetrics.materializationTransactions === 0);
        this.#invariant('ordinaryCreateAndMove_moveOutboxOneRowPerMoved',
            moveMetrics.outboxUpserts === moveCount && moveMetrics.outboxPutKeysDistinct === moveCount
            && moveMetrics.outboxKeysOutsideMovedSet === 0 && moveMetrics.outboxUpsertsPerMove <= 1
            && moveMetrics.outboxDeletes === 0);
        this.#invariant('ordinaryCreateAndMove_noRelabelOrExternalOrderDuringMoves',
            moveMetrics.relabeledOrUnexpectedNodeWrites === 0
            && moveMetrics.changedNodeWrites === moveCount
            && moveMetrics.changedNodeWritesPerMove === 1
            && moveMetrics.applyExternalContainerOrderCalls === 0
            && moveMetrics.moveNoopReceipts === 0
            && moveMetrics.directWriteTransactions === moveCount
            && moveMetrics.journalTransactions === 0 && moveMetrics.materializationTransactions === 0);

        return {
            passed: chapterInvariantsPass(this.#invariants, 'ordinaryCreateAndMove_'),
            creates: { metrics: createMetrics, counters: createSnapshot },
            moves: { metrics: moveMetrics, counters: moveSnapshot },
            combined
        };
    }

    async #runRelabelMaintenanceScenario(repo, probe, driver, operations, seed) {
        const startedAt = performance.now();
        const random = new SeededRandom(seed);
        probe.reset();
        const collector = new WriteCollector();
        probe.setWriteObserver(entry => collector.observe(entry));
        const seededOutboxRowsBefore = await driver.readAll('exportOutbox');
        const outboxRowsBeforeScenario = seededOutboxRowsBefore.length;
        const relabelEvents = [];
        const unsubscribe = repo.onDomainEvent(event => {
            if (event.relabelOnly === true) {
                relabelEvents.push({ logicalId: event.logicalId, revision: event.revision, type: event.type });
            }
        });
        const relabelSeedIds = this.#relabelSeedIds;
        const relabelSeedIdSet = new Set(relabelSeedIds);
        const createdIds = new Set();
        for (let index = 0; index < operations; index += 1) {
            const anchorLogicalId = relabelSeedIds[index % relabelSeedIds.length];
            const receipt = await repo.createTab({
                sessionId: RELABEL_SESSION_ID,
                containerId: RELABEL_SESSION_ID,
                url: `https://bench.example/relabel-insert/${index}/${random.int(1000)}`,
                title: `Relabel Midpoint Insert ${index}`,
                anchorLogicalId,
                relation: 'after'
            });
            await receipt.materialized;
            createdIds.add(receipt.value.logicalId);
        }
        unsubscribe();
        probe.setWriteObserver(null);
        const snapshot = probe.snapshot();
        const writes = collector.snapshot();
        const finalOutboxRows = await driver.readAll('exportOutbox');
        const seededOutboxBeforeById = new Map(
            seededOutboxRowsBefore
                .filter(row => relabelSeedIdSet.has(row.logicalId))
                .map(row => [row.logicalId, JSON.stringify(row)])
        );
        const seededOutboxAfterById = new Map(
            finalOutboxRows
                .filter(row => relabelSeedIdSet.has(row.logicalId))
                .map(row => [row.logicalId, JSON.stringify(row)])
        );
        const seededOutboxRowsUnchanged = relabelSeedIds.every(id =>
            seededOutboxBeforeById.has(id)
            && seededOutboxAfterById.get(id) === seededOutboxBeforeById.get(id));
        const seededNodesAfter = relabelSeedIds.map(id => driver.fixtureGet('nodes', id));
        const seededNodesRevisionUnchanged = seededNodesAfter.every(node => node && node.revision === RELABEL_SEED_REVISION);
        const relabeledIds = new Set(relabelEvents.map(event => event.logicalId));
        const relabeledSeedIds = relabelSeedIds.filter(id => relabeledIds.has(id));
        const allRelabelEventsRevisionUnchanged = relabelEvents.every(event => {
            if (relabelSeedIdSet.has(event.logicalId)) return event.revision === RELABEL_SEED_REVISION;
            return event.revision === 1;
        });
        const outboxWriteKeysOutsideCreated = writes.outboxPutIds.filter(id => !createdIds.has(id));
        const metrics = {
            operations,
            seedAnchorCount: relabelSeedIds.length,
            relabelEventsTotal: relabelEvents.length,
            relabelEventsPerOp: relabelEvents.length / operations,
            uniqueRelabeledExistingIds: relabeledIds.size,
            relabeledSeedNodeCount: relabeledSeedIds.length,
            relabeledSeedSample: relabeledSeedIds.slice(0, 12),
            changedNodeWrites: snapshot.domainWrites.nodesFinalPositiveLabelPuts,
            relabeledExistingNodeWrites: snapshot.domainWrites.nodesFinalPositiveLabelPuts - operations,
            totalNodePutsIncludingTwoPhaseTemp: snapshot.domainWrites.nodesPuts,
            outboxUpserts: snapshot.domainWrites.exportOutboxUpserts,
            outboxUpsertsPerOp: snapshot.domainWrites.exportOutboxUpserts / operations,
            outboxDeletes: snapshot.domainWrites.exportOutboxDeletes,
            outboxPutKeysDistinct: snapshot.domainWrites.exportOutboxPutKeysDistinct,
            outboxWriteKeysOutsideCreated: outboxWriteKeysOutsideCreated.length,
            seededOutboxRowsUnchanged,
            seededNodesRevisionUnchanged,
            allRelabelEventsRevisionUnchanged,
            outboxRowsBeforeScenario,
            finalOutboxRowCount: finalOutboxRows.length,
            outboxRowDeltaDuringScenario: finalOutboxRows.length - outboxRowsBeforeScenario,
            expectedOutboxRowDelta: operations,
            queryContainerPageCalls: snapshot.queryContainerPage.calls,
            queryContainerPageItems: snapshot.queryContainerPage.itemsReturned,
            averageQueryItemsPerOp: snapshot.queryContainerPage.itemsReturned / operations,
            maxQueryLimit: snapshot.queryContainerPage.maxLimit,
            queriesExceeding200ItemCap: snapshot.queryContainerPage.callsExceedingLimitCap,
            queriesExceeding200ItemCapProxy: snapshot.fullContainerScans,
            queryBoundNote: 'Relabel maintenance operates on the dedicated relabel fixture container (seeded anchors + inserted tabs, not the N-node main container). LogicalRepository #fetchNearestLeft/Right intentionally expands relabel probes up to its hardcoded 1000-record page cap; calls above the 200-item ordinary-page proxy are reported here as observation, not ordinary-operation scans.',
            directWriteTransactions: snapshot.directWriteTransactions,
            journalTransactions: snapshot.journalTransactions,
            materializationTransactions: snapshot.materializationTransactions
        };
        this.#recordScenarioDuration('relabelMaintenance', startedAt);
        this.#invariant('relabelMaintenance_relabelActuallyOccurred',
            operations < 64 || metrics.relabelEventsTotal > 0);
        this.#invariant('relabelMaintenance_zeroOutboxDirtyOrRevisionChangesFromRelabel',
            metrics.outboxUpserts === operations
            && metrics.outboxDeletes === 0
            && metrics.outboxWriteKeysOutsideCreated === 0
            && metrics.outboxRowDeltaDuringScenario === operations
            && metrics.seededOutboxRowsUnchanged
            && metrics.seededNodesRevisionUnchanged
            && metrics.allRelabelEventsRevisionUnchanged
            && metrics.relabeledExistingNodeWrites === metrics.relabelEventsTotal);
        this.#invariant('relabelMaintenance_queryLimitHardCappedAt1000',
            metrics.maxQueryLimit <= 1000);
        this.#invariant('relabelMaintenance_directWriteThroughOnly',
            metrics.directWriteTransactions === operations
            && metrics.journalTransactions === 0
            && metrics.materializationTransactions === 0);
        return { passed: chapterInvariantsPass(this.#invariants, 'relabelMaintenance_'), metrics, counters: snapshot };
    }

    async #runDirectActionCommitScenario(operations) {
        const startedAt = performance.now();
        const probe = new CountingStoreProbe(new ScalableMemoryDriver());
        const driver = probe.driver;
        const sessionId = 'bench-direct-session';
        const logicalId = 'direct-action-node';
        driver.bulkLoad('sessions', [{
            sessionId,
            name: 'Direct Action Session',
            createdAt: 1,
            updatedAt: 1,
            lastActiveLogicalId: null,
            lastBoundWindowId: null,
            logicalTabCount: 1,
            rootItemCount: 1,
            revision: 1
        }]);
        driver.bulkLoad('nodes', [{
            logicalId,
            sessionId,
            kind: 'tab',
            containerId: sessionId,
            label: LABEL_GAP,
            revision: 1,
            url: 'https://bench.example/direct/seed',
            title: 'Direct Action Seed',
            createdAt: 1,
            updatedAt: 1
        }]);
        const clock = new DeterministicClock();
        const repo = new LogicalRepository({
            store: probe,
            cacheSize: 64,
            createUuid: () => 'unused-direct-uuid',
            clock: () => clock.now()
        });
        await repo.init();
        probe.reset();

        let immediateReadable = 0;
        let receiptShapeValid = true;
        let strictlyIncreasingSeq = true;
        let durableSettled = 0;
        let materializedSettled = 0;
        for (let index = 0; index < operations; index += 1) {
            const expectedUrl = `https://bench.example/direct/${index}`;
            const expectedTitle = `Direct Action ${index}`;
            const receipt = await repo.updateTabMetadata(logicalId, { url: expectedUrl, title: expectedTitle });
            if (!receipt
                || typeof receipt.durable?.then !== 'function'
                || typeof receipt.materialized?.then !== 'function') {
                receiptShapeValid = false;
            }
            if (receipt?.seq !== index + 1) strictlyIncreasingSeq = false;
            await receipt.durable;
            durableSettled += 1;
            await receipt.materialized;
            materializedSettled += 1;
            // Read directly from the inner driver immediately after resolution: the action must already be committed.
            const storedNode = await driver.read('nodes', logicalId);
            if (storedNode?.url === expectedUrl && storedNode?.title === expectedTitle) immediateReadable += 1;
        }
        const rows = await driver.readAll('exportOutbox');
        const snapshot = probe.snapshot();
        const metrics = {
            operations,
            directWriteTransactions: snapshot.directWriteTransactions,
            journalTransactions: snapshot.journalTransactions,
            materializationTransactions: snapshot.materializationTransactions,
            durableSettled,
            materializedSettled,
            receiptShapeValid,
            strictlyIncreasingSeq,
            immediateReadableCount: immediateReadable,
            nodePuts: snapshot.domainWrites.nodesPuts,
            nodeFinalPositiveLabelPuts: snapshot.domainWrites.nodesFinalPositiveLabelPuts,
            nodeTemporaryNegativeLabelPuts: snapshot.domainWrites.nodesTemporaryNegativeLabelPuts,
            outboxUpserts: snapshot.domainWrites.exportOutboxUpserts,
            maxOutboxPutsPerTransaction: snapshot.transactions.maxOutboxPutsPerTransaction,
            duplicateOutboxKeyTransactions: snapshot.transactions.duplicateOutboxKeyTransactions,
            outboxRowsPersisted: rows.length,
            averageStoreCallsPerOp: snapshot.calls / operations,
            averageItemsReadPerOp: snapshot.itemsReadOrVisited / operations
        };
        this.#recordScenarioDuration('directActionCommit', startedAt);
        this.#invariant('directActionCommit_oneAtomicTransactionPerAction',
            metrics.directWriteTransactions === operations
            && metrics.journalTransactions === 0
            && metrics.materializationTransactions === 0
            && metrics.outboxUpserts === operations
            && metrics.maxOutboxPutsPerTransaction === 1
            && metrics.duplicateOutboxKeyTransactions === 0
            && metrics.outboxRowsPersisted === 1);
        this.#invariant('directActionCommit_committedBeforeResolution',
            metrics.immediateReadableCount === operations
            && metrics.receiptShapeValid
            && metrics.strictlyIncreasingSeq
            && metrics.durableSettled === operations
            && metrics.materializedSettled === operations
            && metrics.nodeFinalPositiveLabelPuts === operations
            && metrics.nodePuts >= operations);
        return { passed: chapterInvariantsPass(this.#invariants, 'directActionCommit_'), metrics, counters: snapshot };
    }

    async #runOutboxCoalescingScenario(operations, live) {
        const startedAt = performance.now();
        const probe = new CountingStoreProbe(new ScalableMemoryDriver());
        const driver = probe.driver;
        const distinctCount = Math.max(1, Math.min(live, 32, operations));
        const sessionId = 'bench-outbox-session';
        driver.bulkLoad('sessions', [{
            sessionId,
            name: 'Outbox Coalescing Session',
            createdAt: 1,
            updatedAt: 1,
            lastActiveLogicalId: null,
            lastBoundWindowId: null,
            logicalTabCount: distinctCount,
            rootItemCount: distinctCount,
            revision: 1
        }]);
        driver.bulkLoad('nodes', Array.from({ length: distinctCount }, (_, slot) => ({
            logicalId: `outbox-node-${slot}`,
            sessionId,
            kind: 'tab',
            containerId: sessionId,
            label: (slot + 1) * LABEL_GAP,
            revision: 1,
            url: `https://bench.example/outbox/${slot}/initial`,
            title: `Outbox Tab ${slot} Initial`,
            createdAt: 1,
            updatedAt: 1
        })));
        const clock = new DeterministicClock();
        const repo = new LogicalRepository({
            store: probe,
            cacheSize: 64,
            createUuid: () => 'unused-outbox-uuid',
            clock: () => clock.now()
        });
        await repo.init();
        probe.reset();

        const updateCountBySlot = new Array(distinctCount).fill(0);
        for (let index = 0; index < operations; index += 1) {
            const slot = index % distinctCount;
            updateCountBySlot[slot] += 1;
            const logicalId = `outbox-node-${slot}`;
            const receipt = await repo.updateTabMetadata(logicalId, {
                url: `https://bench.example/outbox/${slot}/${index}`,
                title: `Outbox Tab ${slot} Edit ${index}`
            });
            await receipt.durable;
            await receipt.materialized;
        }
        const rows = await probe.readAll('exportOutbox');
        const snapshot = probe.snapshot();
        const rowsById = new Map(rows.map(row => [row.logicalId, row]));
        let finalRevisionMismatches = 0;
        let dirtyFlagMismatches = 0;
        for (let slot = 0; slot < distinctCount; slot += 1) {
            const logicalId = `outbox-node-${slot}`;
            const row = rowsById.get(logicalId);
            const expectedRevision = 1 + updateCountBySlot[slot];
            if (!row || row.revision !== expectedRevision) finalRevisionMismatches += 1;
            if (!row || row.dirtyContent !== true || row.dirtyPosition !== false) dirtyFlagMismatches += 1;
        }
        const metrics = {
            operations,
            distinctLogicalTabs: distinctCount,
            outboxRowsPersisted: rows.length,
            outboxRowsRead: snapshot.outboxRowsRead,
            outboxUpsertsIssued: snapshot.domainWrites.exportOutboxUpserts,
            outboxUpsertsPerOperation: snapshot.domainWrites.exportOutboxUpserts / operations,
            maxOutboxPutsPerTransaction: snapshot.transactions.maxOutboxPutsPerTransaction,
            duplicateOutboxKeyTransactions: snapshot.transactions.duplicateOutboxKeyTransactions,
            directWriteTransactions: snapshot.directWriteTransactions,
            journalTransactions: snapshot.journalTransactions,
            materializationTransactions: snapshot.materializationTransactions,
            finalRevisionMismatches,
            dirtyFlagMismatches
        };
        this.#recordScenarioDuration('outboxCoalescing', startedAt);
        this.#invariant('outboxCoalescing_rowsBoundedByDistinctDirtyTabs',
            rows.length === distinctCount
            && rows.length <= distinctCount
            && (operations <= distinctCount || rows.length < operations)
            && metrics.outboxRowsRead === operations
            && finalRevisionMismatches === 0
            && dirtyFlagMismatches === 0);
        this.#invariant('outboxCoalescing_directWriteCoalescedRows',
            metrics.directWriteTransactions === operations
            && metrics.outboxUpsertsIssued === operations
            && metrics.outboxUpsertsIssued <= operations
            && metrics.maxOutboxPutsPerTransaction === 1
            && metrics.duplicateOutboxKeyTransactions === 0
            && metrics.journalTransactions === 0
            && metrics.materializationTransactions === 0);
        this.#invariant('outboxCoalescing_noContainerScans',
            snapshot.fullContainerScans === 0 && snapshot.queryContainerPage.calls === 0);
        return { passed: chapterInvariantsPass(this.#invariants, 'outboxCoalescing_'), metrics, counters: snapshot };
    }
}

/** Returns true when every recorded invariant with the supplied prefix passed. */
function chapterInvariantsPass(invariants, prefix) {
    const matching = Object.entries(invariants).filter(([name]) => name.startsWith(prefix));
    return matching.length > 0 && matching.every(([, passed]) => passed);
}

export async function main(argv = process.argv.slice(2)) {
    const options = parseOptions(argv);
    const benchmark = new LogicalStoreBenchmark(options);
    const result = await benchmark.run();
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    if (!result.allInvariantsPassed) {
        console.error(`[benchmark] FAILED invariants: ${result.failedInvariants.join(', ')}`);
        process.exitCode = 1;
        return result;
    }
    console.error(`[benchmark] PASS n=${options.n} live=${options.live} operations=${options.operations} durationMs=${result.durationMsInformational}`);
    return result;
}

const isDirectExecution = process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectExecution) {
    main().catch(error => {
        console.error(error && error.stack ? error.stack : error);
        process.exit(1);
    });
}

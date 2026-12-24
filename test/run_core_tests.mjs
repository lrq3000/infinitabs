#!/usr/bin/env node
// Cross-platform deterministic runner for every test/core/*.test.mjs suite.
//
// Shell glob expansion of `test/core/*.test.mjs` behaves differently across Ubuntu bash, Windows PowerShell and Windows cmd, and a single Windows command line can exceed the CreateProcess length limit when many core suites are added. This script therefore enumerates the directory with node:fs (no glob dependency), sorts file names for stable ordering across hosts, and spawns `node --test` on bounded batches (25 files) via process.execPath. Each batch inherits stdio so Node's native test reporter streams unchanged, and any non-zero batch exit makes the runner exit non-zero while still running the remaining batches to surface all failures in one CI step.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_TEST_DIR = path.join(REPO_ROOT, 'test', 'core');
// Keep each child command line well below Windows' ~32K CreateProcess limit while amortizing process startup.
const BATCH_SIZE = 25;

function discoverCoreTests() {
    return fs.readdirSync(CORE_TEST_DIR, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
        .map(entry => entry.name)
        .sort();
}

function runBatch(testNames, batchIndex, batchCount) {
    const relativeFiles = testNames.map(name => path.join('test', 'core', name));
    console.log(`[run_core_tests] batch ${batchIndex}/${batchCount}: ${relativeFiles.length} file(s)`);
    const result = spawnSync(process.execPath, ['--test', ...relativeFiles], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        windowsHide: true
    });
    if (result.error) {
        console.error(`[run_core_tests] failed to spawn node --test: ${result.error.message}`);
        return false;
    }
    if (result.status !== 0) {
        console.error(`[run_core_tests] batch ${batchIndex}/${batchCount} failed with exit code ${result.status ?? 'null'}${result.signal ? `, signal ${result.signal}` : ''}`);
        return false;
    }
    return true;
}

function main() {
    const files = discoverCoreTests();
    if (files.length === 0) {
        console.error('[run_core_tests] no test/core/*.test.mjs files found');
        process.exitCode = 1;
        return;
    }
    console.log(`[run_core_tests] discovered ${files.length} core test file(s)`);
    let allPassed = true;
    const batchCount = Math.ceil(files.length / BATCH_SIZE);
    for (let index = 0; index < files.length; index += BATCH_SIZE) {
        const batch = files.slice(index, index + BATCH_SIZE);
        const batchIndex = Math.floor(index / BATCH_SIZE) + 1;
        if (!runBatch(batch, batchIndex, batchCount)) allPassed = false;
    }
    console.log(`[run_core_tests] ${allPassed ? 'PASS' : 'FAIL'}: ${files.length} core test file(s) in ${batchCount} batch(es)`);
    if (!allPassed) process.exitCode = 1;
}

main();

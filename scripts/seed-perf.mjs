#!/usr/bin/env node
/**
 * Runs the Phase 7 10,000-case seed load test.
 *
 * Cross-platform wrapper: sets the perf scale, then runs the opt-in seed test.
 * The seed is dev-only and never ships in the desktop bundle.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
const result = spawnSync(bin, ['run', 'tests/perf/seed10k.test.ts', '--reporter=verbose'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    PERF_DB: '1',
    PERF_CASES: process.env.PERF_CASES || '10000',
    PERF_PAYMENTS: process.env.PERF_PAYMENTS || '50000',
    PERF_ATTACH_KB: process.env.PERF_ATTACH_KB || '1',
  },
});
process.exit(result.status ?? 1);

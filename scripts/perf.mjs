#!/usr/bin/env node
/**
 * Runs the opt-in database performance harnesses with PERF_DB=1.
 * Cross-platform wrapper so `npm run perf` works on Windows and POSIX.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const result = spawnSync(process.execPath, [vitest, 'run', 'tests/perf', '--reporter=verbose'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, PERF_DB: '1' },
});
process.exit(result.status ?? 1);

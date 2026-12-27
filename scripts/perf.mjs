#!/usr/bin/env node
/**
 * Runs the opt-in database performance harnesses with PERF_DB=1.
 * Cross-platform wrapper so `npm run perf` works on Windows and POSIX.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
const result = spawnSync(bin, ['run', 'tests/perf', '--reporter=verbose'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, PERF_DB: '1' },
});
process.exit(result.status ?? 1);

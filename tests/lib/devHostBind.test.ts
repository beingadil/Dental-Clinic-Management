import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Dev-server bind contract.
 *
 * `vite.config.ts` binds the dev server to loopback on purpose: the Jarvis dev
 * bridge can spend the operator's real provider key, so exposing the port to
 * the LAN would hand that bridge to every other machine on it. The `dev`
 * script used to pass `--host=0.0.0.0`, which silently overrode that bind.
 * Remote dev stays possible as an explicit opt-in on the command line:
 * `npm run dev -- --host 0.0.0.0`.
 */
const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };

describe('dev server bind', () => {
  it('does not override the loopback bind with a --host flag', () => {
    expect(pkg.scripts.dev).not.toMatch(/--host(?:=|\s)/);
  });

  it('still runs on the expected port', () => {
    expect(pkg.scripts.dev).toContain('--port=3000');
  });

  it('keeps the explicit loopback bind in the vite config', () => {
    expect(read('vite.config.ts')).toMatch(/host:\s*'127\.0\.0\.1'/);
  });
});

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The desktop interaction performance fix is a global CSS neutralizer: motion,
 * filters and backdrop blur are disabled everywhere so module CSS cannot
 * quietly reintroduce the per-cursor-move repaints that made the app feel laggy.
 *
 * The source assertion always runs. The built-bundle assertion runs when a
 * `dist` from the current tree is present (the `perf` / build workflow produces
 * one); it is skipped on a fresh checkout rather than failing the unit suite.
 */
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

const NEUTRALIZER = [
  /animation:\s*none\s*!important/,
  /transition:\s*none\s*!important/,
  /filter:\s*none\s*!important/,
  /backdrop-filter:\s*none\s*!important/,
];

describe('global CSS neutralizer', () => {
  it('is present in the source stylesheet', () => {
    const css = read('src/index.css');
    expect(css).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{[^}]*animation:\s*none\s*!important/s);
    expect(css).toMatch(/html \*,\s*html \*::before,\s*html \*::after\s*\{[^}]*backdrop-filter:\s*none\s*!important/s);
    for (const pattern of NEUTRALIZER) expect(css, String(pattern)).toMatch(pattern);
  });

  it('survives the production CSS build when dist is present', () => {
    const cssDir = resolve(root, 'dist/assets');
    if (!existsSync(cssDir)) return;
    const files = readFileSync(resolve(root, 'dist/index.html'), 'utf8');
    const cssFiles = [...files.matchAll(/assets\/[^"']+\.css/g)].map((m) => m[0]);
    expect(cssFiles.length).toBeGreaterThan(0);
    const css = cssFiles.map((f) => readFileSync(resolve(root, 'dist', f), 'utf8')).join('\n');
    for (const pattern of NEUTRALIZER) expect(css, String(pattern)).toMatch(pattern);
  });
});

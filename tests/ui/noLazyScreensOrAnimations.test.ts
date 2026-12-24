import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const tsxFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? tsxFiles(full) : name.endsWith('.tsx') ? [full] : [];
  });

/**
 * Desktop performance contract: no deferred view chunks (each sidebar click
 * would stall while a chunk resolves) and no animations / transitions /
 * backdrop-filter blurs (WebView2 software compositing drops frames on hover).
 */
describe('no lazy screens or lazy animations', () => {
  it('does not lazy-load the app shell or any view/tab/modal anywhere in src', () => {
    const main = read('src/main.tsx');
    expect(main).not.toMatch(/\blazy\(/);
    expect(main).not.toMatch(/<Suspense\b/);
    expect(main).toMatch(/^import App from '\.\/App'/m);
    expect(read('src/App.tsx')).toMatch(/^import \{ DashboardView \} from /m);

    // Sweeps App.tsx, SettingsView.tsx, ReportsView.tsx and every other screen.
    for (const file of tsxFiles('src')) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/\blazy\(/);
      expect(src, file).not.toMatch(/<Suspense\b/);
      if (!file.endsWith('ViewFallbacks.tsx')) {
        expect(src, file).not.toContain('ViewLoadingFallback');
      }
    }
  });

  it('globally disables animation, transition and blur effects', () => {
    const css = read('src/index.css');
    expect(css).toMatch(/animation:\s*none\s*!important/);
    expect(css).toMatch(/transition:\s*none\s*!important/);
    expect(css).toMatch(/backdrop-filter:\s*none\s*!important/);
    expect(css).toMatch(/filter:\s*none\s*!important/);
  });
});

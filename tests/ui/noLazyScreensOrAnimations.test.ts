import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/**
 * Desktop performance contract: no deferred view chunks (each sidebar click
 * would stall while a chunk resolves) and no animations / transitions /
 * backdrop-filter blurs (WebView2 software compositing drops frames on hover).
 */
describe('no lazy screens or lazy animations', () => {
  it('does not lazy-load the app shell or views', () => {
    const main = read('src/main.tsx');
    const app = read('src/App.tsx');
    expect(main).not.toMatch(/\blazy\(/);
    expect(main).not.toMatch(/<Suspense\b/);
    expect(main).toMatch(/^import App from '\.\/App'/m);
    expect(app).not.toMatch(/\blazy\(/);
    expect(app).not.toMatch(/<Suspense\b/);
    expect(app).not.toContain('ViewLoadingFallback');
    const settings = read('src/components/settings/SettingsView.tsx');
    expect(settings).not.toMatch(/\blazy\(/);
    expect(settings).not.toMatch(/<Suspense\b/);
  });

  it('globally disables animation, transition and blur effects', () => {
    const css = read('src/index.css');
    expect(css).toMatch(/animation:\s*none\s*!important/);
    expect(css).toMatch(/transition:\s*none\s*!important/);
    expect(css).toMatch(/backdrop-filter:\s*none\s*!important/);
    expect(css).toMatch(/filter:\s*none\s*!important/);
  });
});

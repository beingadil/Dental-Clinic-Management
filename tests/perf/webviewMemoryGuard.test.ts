import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('WebView2 memory budget guard (§2.5)', () => {
  it('tauri config caps WebView2 JS heap to bound renderer memory', () => {
    const conf = JSON.parse(readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      app?: { windows?: Array<{ additionalBrowserArgs?: string }> };
    };
    const args = conf.app?.windows?.[0]?.additionalBrowserArgs ?? '';
    expect(args).toMatch(/--js-flags=--max-old-space-size=\d+/);
    const m = args.match(/--max-old-space-size=(\d+)/);
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(256);
    expect(Number(m?.[1])).toBeLessThanOrEqual(1024);
  });
});

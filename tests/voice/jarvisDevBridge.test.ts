/**
 * The browser dev bridge — static source scan.
 *
 * A `vite dev` browser has no Tauri IPC, so the Vite process answers
 * `/__jarvis/*` itself for local testing. That is the only place the page may
 * open a connection to anything model-related, and it must stay inside those
 * bounds: the provider client still carries no `fetch()`, the bridge is gated
 * on `import.meta.env.DEV`, every route is same-origin, and the middleware runs
 * only for `vite dev` (`apply: 'serve'`), never in a build.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

describe('the dev bridge is a same-origin dev-server proxy', () => {
  it('calls only the /__jarvis routes, with no provider URL or credential', () => {
    const bridge = readSrc('services/jarvisDevBridge.ts');
    expect(bridge).toContain("BRIDGE_ROOT = '/__jarvis'");
    expect(/https?:\/\//.test(bridge), 'the bridge must not name a provider URL').toBe(false);
    expect(/Authorization/.test(bridge), 'the bridge must not build an Authorization header').toBe(false);
    expect(/Bearer\s/.test(bridge), 'the bridge must not carry a bearer token').toBe(false);
  });

  it('is compiled out of a build and unreachable in the desktop shell', () => {
    const bridge = readSrc('services/jarvisDevBridge.ts');
    expect(bridge).toContain('import.meta.env?.DEV');
    const client = readSrc('services/jarvisAi.ts');
    expect(/\bfetch\s*\(/.test(client), 'jarvisAi.ts must not call fetch()').toBe(false);
    expect(client).toContain('devBridgeEnabled(isDesktop())');
  });

  it('runs its middleware for the dev server only', () => {
    const vite = readFileSync(fileURLToPath(new URL('../../vite.config.ts', import.meta.url)), 'utf8');
    expect(vite).toContain("apply: 'serve'");
    expect(vite).toContain("server.middlewares.use('/__jarvis'");
  });
});

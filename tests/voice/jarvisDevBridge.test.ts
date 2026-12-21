/**
 * The browser dev bridge.
 *
 * A `vite dev` browser has no Tauri IPC, so the Vite process answers
 * `/__jarvis/*` itself for local testing. That is the only place the page may
 * open a connection to anything model-related, and it must stay inside those
 * bounds: the provider client still carries no `fetch()`, the bridge is gated
 * on `import.meta.env.DEV`, every route is same-origin, and the middleware runs
 * only for `vite dev` (`apply: 'serve'`), never in a build.
 *
 * J-05 (S1): the bridge used to read and write the *production* key file and
 * would attach the stored key to a page-supplied `baseUrl`. These probes pin
 * the hardened contract: a per-run secret header, pinned provider hosts, a
 * loopback Origin + JSON Content-Type, and a dev-only key file.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_SECRET_HEADER,
  authorizeBridgeRequest,
  createBridgeSecret,
  createJarvisKeyStore,
  pinProviderBaseUrl,
  productionKeyFile,
  resolveDevKeyFile,
} from '../../scripts/jarvisDevBridgeServer';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

const readRoot = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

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
    const vite = readRoot('vite.config.ts');
    expect(vite).toContain("apply: 'serve'");
    expect(vite).toContain("server.middlewares.use('/__jarvis'");
  });

  it('sends the per-run secret header from the page', () => {
    const bridge = readSrc('services/jarvisDevBridge.ts');
    expect(BRIDGE_SECRET_HEADER).toBe('X-Jarvis-Bridge-Secret');
    expect(bridge).toContain(BRIDGE_SECRET_HEADER);
  });

  it('pins the dev server to loopback and uses the hardened helpers', () => {
    const vite = readRoot('vite.config.ts');
    expect(vite).toContain("host: '127.0.0.1'");
    expect(vite).toContain('pinProviderBaseUrl');
    expect(vite).toContain('authorizeBridgeRequest');
    expect(vite).toContain('JARVIS_DEV_KEY_FILE');
  });
});

describe('the dev bridge authenticates every request', () => {
  const secret = 'a'.repeat(64);
  const valid = {
    method: 'POST',
    origin: 'http://127.0.0.1:3000',
    contentType: 'application/json',
    remoteAddress: '127.0.0.1',
    secret,
  };

  it('issues a fresh, unguessable secret per run', () => {
    const first = createBridgeSecret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(createBridgeSecret()).not.toBe(first);
  });

  it('refuses a request without the per-run secret header', () => {
    expect(authorizeBridgeRequest({ ...valid, secret: undefined }, secret).allow).toBe(false);
    expect(authorizeBridgeRequest({ ...valid, secret: '' }, secret).allow).toBe(false);
    expect(authorizeBridgeRequest({ ...valid, secret: 'b'.repeat(64) }, secret).allow).toBe(false);
  });

  it('allows a same-origin JSON request that carries the secret', () => {
    expect(authorizeBridgeRequest(valid, secret)).toMatchObject({ allow: true });
    expect(authorizeBridgeRequest({ ...valid, origin: 'http://localhost:3000' }, secret).allow).toBe(true);
  });

  it('rejects a foreign Origin', () => {
    for (const origin of ['https://evil.example', 'http://192.168.1.10:3000', 'null', undefined]) {
      expect(authorizeBridgeRequest({ ...valid, origin }, secret).allow,
        `origin ${String(origin)} must be rejected`).toBe(false);
    }
  });

  it('rejects a non-JSON Content-Type on a body-carrying request', () => {
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
      expect(authorizeBridgeRequest({ ...valid, contentType }, secret).allow,
        `content-type ${String(contentType)} must be rejected`).toBe(false);
    }
    expect(authorizeBridgeRequest({ ...valid, contentType: 'application/json; charset=utf-8' }, secret).allow).toBe(true);
  });

  it('rejects a cross-site request even when the browser omits Origin', () => {
    // `Sec-Fetch-Site` is set by the browser on every request and cannot be
    // forged by page script; it is the backstop for requests that carry no
    // Origin at all (a no-cors GET, or a browser that omits it on POST).
    expect(
      authorizeBridgeRequest({ ...valid, method: 'GET', origin: undefined, secFetchSite: 'cross-site' }, secret).allow,
    ).toBe(false);
    // A same-origin page request and a non-browser client (no header) stay allowed.
    expect(
      authorizeBridgeRequest({ ...valid, secFetchSite: 'same-origin' }, secret).allow,
    ).toBe(true);
    expect(
      authorizeBridgeRequest({ ...valid, secFetchSite: undefined }, secret).allow,
    ).toBe(true);
  });

  it('rejects a request from another machine', () => {
    expect(authorizeBridgeRequest({ ...valid, remoteAddress: '192.168.1.10' }, secret).allow).toBe(false);
    expect(authorizeBridgeRequest({ ...valid, remoteAddress: undefined }, secret).allow).toBe(false);
  });

  it('rejects every request when no secret was configured', () => {
    expect(authorizeBridgeRequest(valid, '').allow).toBe(false);
  });
});

describe('the dev bridge pins provider hosts', () => {
  it('ignores a page-supplied baseUrl for a known provider', () => {
    expect(pinProviderBaseUrl('groq', 'https://evil.example/steal')).toBe('https://api.groq.com/openai/v1');
    expect(pinProviderBaseUrl('GROQ', 'http://127.0.0.1:9999')).toBe('https://api.groq.com/openai/v1');
    expect(pinProviderBaseUrl('openrouter', 'https://evil.example')).toBe('https://openrouter.ai/api/v1');
  });

  it('honours only https endpoints for an unknown provider', () => {
    expect(pinProviderBaseUrl('custom', 'http://evil.example')).toBeNull();
    expect(pinProviderBaseUrl('custom', '')).toBeNull();
    expect(pinProviderBaseUrl('custom', `https://mine.example/${'a'.repeat(600)}`)).toBeNull();
    expect(pinProviderBaseUrl('custom', ' https://mine.example/api/ ')).toBe('https://mine.example/api');
  });
});

describe('the dev bridge never touches the production key file', () => {
  let temp: string | null = null;
  afterEach(() => {
    if (temp) rmSync(temp, { recursive: true, force: true });
    temp = null;
  });
  const tempRoot = (): string => (temp = mkdtempSync(path.join(os.tmpdir(), 'jarvis-dev-bridge-')));
  const options = () => ({ env: { APPDATA: tempRoot() }, platform: 'win32' as const, homedir: temp! });

  it('resolves a dev-only file and refuses the production path', () => {
    const opts = options();
    const production = productionKeyFile(opts);
    expect(production).toBe(path.join(temp!, 'pk.dentalsolutions.app', 'jarvis-ai.json'));

    const byDefault = resolveDevKeyFile(opts);
    expect(byDefault).not.toBeNull();
    expect(path.resolve(byDefault!)).not.toBe(path.resolve(production));

    const requested = path.join(temp!, 'dev-data', 'jarvis-ai.json');
    expect(resolveDevKeyFile({ ...opts, requested })).toBe(path.resolve(requested));

    expect(resolveDevKeyFile({ ...opts, requested: production })).toBeNull();
    expect(resolveDevKeyFile({ ...opts, requested: production.toUpperCase() })).toBeNull();
  });

  it('reads and writes only the injected dev file', () => {
    const opts = options();
    const production = productionKeyFile(opts);
    mkdirSync(path.dirname(production), { recursive: true });
    writeFileSync(production, JSON.stringify({ keys: { groq: 'production-key' } }), 'utf8');

    const devFile = path.join(temp!, 'dev-data', 'jarvis-ai.json');
    const store = createJarvisKeyStore(devFile);
    expect(store.readKeys()).toEqual({});
    store.saveKey('groq', 'dev-key');
    expect(store.readKeys()).toEqual({ groq: 'dev-key' });

    const untouched = JSON.parse(readFileSync(production, 'utf8')) as { keys: Record<string, string> };
    expect(untouched.keys.groq).toBe('production-key');
  });
});

/**
 * Browser dev-server bridge for Jarvis — development builds only.
 *
 * The desktop shell performs every model call in Rust (`jarvis_ai.rs`), so the
 * page never needs a provider connection. A plain `vite dev` browser has no IPC
 * though, which left the assistant untestable outside the desktop shell. The
 * Vite process therefore answers `/__jarvis/*` itself (`vite.config.ts` →
 * `jarvisDevBridge`): that middleware reads a dev-only key file on the server
 * side, forwards the request, and returns only the model's reply. No key
 * reaches the page and nothing here calls a provider.
 *
 * Every request carries the per-run secret header. `__JARVIS_BRIDGE_SECRET__`
 * is injected by `vite.config.ts` in dev only; the middleware rejects a request
 * without it, so a foreign page cannot drive the bridge.
 *
 * Kept in its own module on purpose. `jarvisAi.ts` is the provider client and
 * must contain no `fetch()` at all (`tests/voice/llmTransportRust.test.ts`);
 * this file is the single dev-only exception, gated on `import.meta.env.DEV`
 * (false in every build) and limited to same-origin routes.
 */

export const BRIDGE_ROOT = '/__jarvis';

/** Must match BRIDGE_SECRET_HEADER in scripts/jarvisDevBridgeServer.ts. */
const BRIDGE_SECRET_HEADER = 'X-Jarvis-Bridge-Secret';

declare const __JARVIS_BRIDGE_SECRET__: string | undefined;

/** The dev-only secret, or '' outside `vite dev` (where the bridge is off). */
const bridgeSecret = (): string =>
  typeof __JARVIS_BRIDGE_SECRET__ === 'string' ? __JARVIS_BRIDGE_SECRET__ : '';

/** True only for `vite dev` outside the desktop shell. */
export const devBridgeEnabled = (isDesktop: boolean): boolean =>
  !isDesktop && !!import.meta.env?.DEV;

export type DevRequestInit = { method?: string; body?: unknown };

/** One call to the dev-server bridge. Null when it is off or the call fails. */
export const devRequest = async <T>(route: `/${string}`, init?: DevRequestInit): Promise<T | null> => {
  try {
    const headers: Record<string, string> = {};
    if (init?.body !== undefined) headers['Content-Type'] = 'application/json';
    const secret = bridgeSecret();
    if (secret) headers[BRIDGE_SECRET_HEADER] = secret;
    const res = await fetch(`${BRIDGE_ROOT}${route}`, {
      method: init?.method ?? 'GET',
      headers: Object.keys(headers).length ? headers : undefined,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (!res.ok) return null;
    return await res.json() as T;
  } catch {
    return null;
  }
};

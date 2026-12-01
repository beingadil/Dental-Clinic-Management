/**
 * Browser dev-server bridge for Jarvis — development builds only.
 *
 * The desktop shell performs every model call in Rust (`jarvis_ai.rs`), so the
 * page never needs a provider connection. A plain `vite dev` browser has no IPC
 * though, which left the assistant untestable outside the desktop shell. The
 * Vite process therefore answers `/__jarvis/*` itself (`vite.config.ts` →
 * `jarvisDevBridge`): that middleware reads the app's own key file on the
 * server side, forwards the request, and returns only the model's reply. No key
 * reaches the page and nothing here calls a provider.
 *
 * Kept in its own module on purpose. `jarvisAi.ts` is the provider client and
 * must contain no `fetch()` at all (`tests/voice/llmTransportRust.test.ts`);
 * this file is the single dev-only exception, gated on `import.meta.env.DEV`
 * (false in every build) and limited to same-origin routes.
 */

export const BRIDGE_ROOT = '/__jarvis';

/** True only for `vite dev` outside the desktop shell. */
export const devBridgeEnabled = (isDesktop: boolean): boolean =>
  !isDesktop && !!import.meta.env?.DEV;

export type DevRequestInit = { method?: string; body?: unknown };

/** One call to the dev-server bridge. Null when it is off or the call fails. */
export const devRequest = async <T>(route: `/${string}`, init?: DevRequestInit): Promise<T | null> => {
  try {
    const res = await fetch(`${BRIDGE_ROOT}${route}`, {
      method: init?.method ?? 'GET',
      headers: init?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (!res.ok) return null;
    return await res.json() as T;
  } catch {
    return null;
  }
};

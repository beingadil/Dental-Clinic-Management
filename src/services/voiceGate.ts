/**
 * Reachability probe for the assistant's provider host.
 *
 * The request itself lives in Rust (`jarvis_probe`): after the CSP tightening
 * the webview is not allowed to talk to any provider host, and a reachability
 * check is not worth reopening that channel. Rust sends a keyless GET to the
 * pinned Groq host - any HTTP answer (even 401) proves the host is reachable,
 * and only a transport error means offline.
 *
 * The Rust probe only knows Groq, so its answer only decides the gate when
 * Groq is the provider the assistant would actually call (J-23). With
 * OpenRouter or a custom endpoint configured, a blocked Groq host says
 * nothing about reachability: the orb stays available and the chat error path
 * reports a real network failure.
 *
 * Cached briefly so the UI doesn't hammer the IPC on every keystroke.
 */
import { invoke } from '@tauri-apps/api/core';
import { getProviders } from './voiceAiRouter';

const CACHE_MS = 8000;

let cached: { at: number; ok: boolean } | null = null;

const remember = (ok: boolean): boolean => {
  cached = { at: Date.now(), ok };
  return ok;
};

/**
 * Does the pinned Groq probe speak for the provider in use?
 *
 * Yes when nothing is configured (it is then the generic online check), and
 * when Groq is the first enabled provider holding a key. No when another
 * provider would be called first.
 */
export const shouldProbeGroq = (providers: Array<Pick<{ id: string; enabled: boolean; hasKey: boolean; priority: number }, 'id' | 'enabled' | 'hasKey' | 'priority'>>): boolean => {
  const primary = providers
    .filter((p) => p.enabled && p.hasKey)
    .sort((a, b) => a.priority - b.priority)[0];
  return !primary || primary.id === 'groq';
};

export const probeAssistantTransport = async (): Promise<boolean> => {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.ok;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return remember(false);
    if (!shouldProbeGroq(getProviders())) {
      // The Groq host is not the one this assistant will call. Assume the
      // configured provider is reachable; its own request reports the error.
      return remember(true);
    }
    // Rust owns the request: the page only learns whether the host answered.
    const ok = await invoke<boolean>('jarvis_probe');
    return remember(ok === true);
  } catch {
    // No IPC (web build) or a transport failure both mean "not reachable".
    return remember(false);
  }
};

export const _resetProbeCacheForTests = (): void => { cached = null; };

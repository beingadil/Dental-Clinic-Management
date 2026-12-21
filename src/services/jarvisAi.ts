/**
 * Jarvis AI IPC client.
 *
 * The LLM calls and the API keys live in Rust (`src-tauri/src/jarvis_ai.rs`),
 * per the project's architecture rule. This module is the only place the
 * webview talks to them:
 *
 *   · `jarvis_ai_keys_present` reports *which* providers have a key — presence
 *     only, a key value never crosses IPC in either direction;
 *   · `jarvis_chat` performs the model request (with provider failover) and
 *     emits `jarvis-ui-action` for `navigate` / `fillForm` tool calls;
 *   · `jarvis_transcribe` uploads a recorded clip.
 *
 * Outside the desktop shell (browser dev build, jsdom tests) every call is
 * unavailable, and the assistant falls back to its offline answers — no key is
 * ever kept in localStorage or shipped in the bundle.
 *
 * The one exception is the browser **dev server**, which carries a loopback
 * bridge (`vite.config.ts` → `/__jarvis/*`) for testing the assistant without
 * building the desktop shell. That middleware runs in the Vite process, reads
 * the app's own key file server-side and forwards the request; the key is never
 * sent to the page and the path does not exist in a production build.
 */
import { invoke } from '@tauri-apps/api/core';
import { devBridgeEnabled, devRequest } from './jarvisDevBridge';

export type JarvisChatError =
  | 'rate_limited'
  | 'invalid_key'
  | 'network_error'
  | 'insufficient_credit'
  | 'invalid_model'
  | 'bad_request'
  | 'server_error';

export interface JarvisChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  name?: string;
}

export interface JarvisToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments: string };
}

export interface JarvisProviderRef {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  priority: number;
  extraHeaders: Record<string, string>;
}

export interface JarvisChatReply {
  content: string | null;
  tool_calls: JarvisToolCall[] | null;
  provider: string;
  provider_name: string;
  error: JarvisChatError | null;
  /** The provider's own error text, when it returned one (shown in Settings). */
  detail?: string | null;
}

export interface JarvisModelList {
  models: string[];
  error: JarvisChatError | null;
  /** The provider's own words when it refused, for Settings to show. */
  detail?: string | null;
}

/** True only inside the Tauri shell — the webview has no IPC elsewhere. */
export const isDesktop = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

/** The dev-server bridge exists only in `vite dev`; a build never calls it. */
const devBridge = (): boolean => devBridgeEnabled(isDesktop());

/* ── key presence (never values) ─────────────────────────────────────────── */

let presentKeys: string[] = [];
let listeners: Array<() => void> = [];

const emit = (): void => {
  for (const listener of listeners) listener();
};

export const subscribeJarvisAi = (listener: () => void): (() => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
};

/** Provider ids that currently hold a key in the desktop backend. */
export const hasJarvisKey = (providerId: string): boolean =>
  presentKeys.includes(providerId.trim().toLowerCase());

export const loadJarvisKeyPresence = async (): Promise<string[]> => {
  let next: string[] = [];
  if (isDesktop()) {
    try {
      const ids = await invoke<string[]>('jarvis_ai_keys_present');
      next = Array.isArray(ids) ? ids : [];
    } catch {
      next = [];
    }
  } else if (devBridge()) {
    const ids = await devRequest<string[]>('/keys');
    next = Array.isArray(ids) ? ids : [];
  }
  presentKeys = next;
  emit();
  return presentKeys;
};

/**
 * Stores a key in the desktop backend. An empty string clears it.
 *
 * `baseUrl` is the endpoint the key belongs to (the custom provider's URL).
 * Rust saves it beside the key and pins the key to it; built-in providers are
 * pinned in Rust and ignore it.
 */
export const setJarvisApiKey = async (providerId: string, key: string, baseUrl?: string): Promise<void> => {
  if (!isDesktop()) {
    if (!devBridge()) return;
    await devRequest('/keys', { method: 'POST', body: { providerId, key, baseUrl } });
    await loadJarvisKeyPresence();
    return;
  }
  await invoke('jarvis_ai_set_key', { providerId, key, baseUrl });
  await loadJarvisKeyPresence();
};

export const clearJarvisApiKey = async (providerId: string): Promise<void> => {
  if (!isDesktop()) {
    if (!devBridge()) return;
    await devRequest('/keys', { method: 'POST', body: { providerId, key: '' } });
    await loadJarvisKeyPresence();
    return;
  }
  await invoke('jarvis_ai_clear_key', { providerId });
  await loadJarvisKeyPresence();
};

/** Fire-and-forget boot load so `groqEnabled()` is truthful on first paint. */
void loadJarvisKeyPresence();

/* ── requests ────────────────────────────────────────────────────────────── */

export interface JarvisChatRequest {
  providers: JarvisProviderRef[];
  messages: JarvisChatMessage[];
  tools: unknown[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  toolChoice?: 'auto' | 'none' | 'any' | 'required';
}

/** One chat-completions request, executed by Rust. Null when unavailable. */
export const jarvisChat = async (request: JarvisChatRequest): Promise<JarvisChatReply | null> => {
  if (!isDesktop()) {
    if (!devBridge()) return null;
    return devRequest<JarvisChatReply>('/chat', { method: 'POST', body: request });
  }
  try {
    return await invoke<JarvisChatReply>('jarvis_chat', {
      providers: request.providers,
      messages: request.messages,
      tools: request.tools,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      timeoutMs: request.timeoutMs,
      toolChoice: request.toolChoice,
    });
  } catch {
    return null;
  }
};

/**
 * Which models the saved key can use, straight from the provider's `/models`.
 *
 * Asked of Rust for the same reason every other provider call is: the request
 * carries the key, so it cannot happen in the page. Only the id list comes back.
 * Outside the desktop shell there is no answer, and Settings keeps its shortlist.
 */
export const listJarvisModels = async (request: {
  providerId: string;
  baseUrl: string;
  extraHeaders?: Record<string, string>;
}): Promise<JarvisModelList> => {
  const empty: JarvisModelList = { models: [], error: null };
  if (!isDesktop()) {
    if (!devBridge()) return empty;
    return (await devRequest<JarvisModelList>('/models', { method: 'POST', body: request })) ?? empty;
  }
  try {
    return await invoke<JarvisModelList>('jarvis_ai_list_models', {
      providerId: request.providerId,
      baseUrl: request.baseUrl,
      extraHeaders: request.extraHeaders ?? {},
    });
  } catch {
    return { models: [], error: 'network_error' };
  }
};

/** Whisper transcription of a recorded clip, uploaded by Rust. */
export const transcribeAudio = async (audioBase64: string, mime: string): Promise<string | null> => {
  if (!isDesktop()) {
    if (!devBridge()) return null;
    const reply = await devRequest<{ text: string | null }>('/transcribe', { method: 'POST', body: { audioB64: audioBase64, mime } });
    return reply?.text ?? null;
  }
  try {
    return await invoke<string | null>('jarvis_transcribe', { audioB64: audioBase64, mime });
  } catch {
    return null;
  }
};

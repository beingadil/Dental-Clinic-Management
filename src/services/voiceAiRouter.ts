/**
 * Multi-provider AI router for Jarvis.
 *
 * Supports Groq, OpenRouter and custom OpenAI-compatible endpoints, tried in
 * priority order with failover on rate limits.
 *
 * The requests and the keys live in Rust (`src-tauri/src/jarvis_ai.rs`), as the
 * project's architecture rule requires: this module keeps only the provider
 * *settings* (enabled, model, base URL) and asks Rust for the model response.
 * A key never enters the page — `hasKey` is presence reported by the backend.
 */
import type { JarvisChatError, JarvisChatMessage, JarvisProviderRef, JarvisToolCall } from './jarvisAi';
import { hasJarvisKey, jarvisChat, listJarvisModels } from './jarvisAi';

export type AiProviderId = 'groq' | 'openrouter' | 'custom';

export interface AiProviderConfig {
  id: AiProviderId;
  name: string;
  baseUrl: string;
  model: string;
  /** Key configured in the desktop backend (presence only, never the value). */
  hasKey: boolean;
  enabled: boolean;
  priority: number;
  /** Extra headers (OpenRouter needs HTTP-Referer + X-Title). */
  extraHeaders: Record<string, string>;
}

export interface AiChatResult {
  content: string | null;
  tool_calls?: JarvisToolCall[] | null;
  provider: AiProviderId;
  providerName: string;
  error: JarvisChatError | null;
  /** The provider's own error text, when it returned one. */
  detail?: string | null;
}

const DEFAULT_PROVIDERS: Omit<AiProviderConfig, 'hasKey'>[] = [
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-120b',
    enabled: true,
    priority: 1,
    extraHeaders: {},
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.1-8b-instruct:free',
    enabled: false,
    priority: 2,
    extraHeaders: {
      'HTTP-Referer': 'https://dental-clinic.local',
      'X-Title': 'Dental Solutions Jarvis',
    },
  },
  {
    id: 'custom',
    name: 'Custom Endpoint',
    baseUrl: 'https://api.example.com/v1',
    model: '',
    enabled: false,
    priority: 3,
    extraHeaders: {},
  },
];

/**
 * Model ids Groq accepts on a free/developer key, most capable first.
 *
 * Groq retires ids on short notice: `llama-3.1-8b-instant` and
 * `llama-3.3-70b-versatile` were shut down on 2026-08-16 and now answer with
 * `400 model_not_found`, so a build that hardcoded one of them fails every
 * request with "model not accepted" and no obvious way out.
 */
export const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];

/** Ids a provider has already shut down (see console.groq.com/docs/deprecations). */
const RETIRED_GROQ_MODELS = new Set([
  'llama-3.1-8b-instant',
  'llama-3.3-70b-versatile',
  'llama3-8b-8192',
  'llama3-70b-8192',
  'llama-3.2-1b-preview',
  'llama-3.2-3b-preview',
  'llama-3.2-11b-vision-preview',
  'llama-3.2-90b-vision-preview',
  'deepseek-r1-distill-llama-70b',
  'gemma2-9b-it',
  'mixtral-8x7b-32768',
  'moonshotai/kimi-k2-instruct-0905',
  'qwen/qwen3-32b',
  'qwen/qwen3.6-27b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'groq/compound',
  'groq/compound-mini',
]);

/** Settings-only keys. Secrets are deliberately absent from this namespace. */
const settingsKey = (id: AiProviderId, field: 'enabled' | 'model' | 'baseUrl') =>
  `ds.ai.${id}.${field}`;

/**
 * Remove the keys older builds wrote into the page's storage. They are live
 * credentials sitting in a webview origin; the next save moves them into Rust
 * and nothing needs the stale copies.
 */
const purgeLegacySecrets = (): void => {
  if (typeof localStorage === 'undefined') return;
  try {
    for (const id of DEFAULT_PROVIDERS) localStorage.removeItem(`ds.ai.${id.id}.key`);
    localStorage.removeItem('ds.voice.groq.key');
  } catch {
    /* storage unavailable — nothing to purge */
  }
};

const loadProviders = (): Omit<AiProviderConfig, 'hasKey'>[] =>
  DEFAULT_PROVIDERS.map((p) => {
    const storedEnabled = typeof localStorage !== 'undefined' ? localStorage.getItem(settingsKey(p.id, 'enabled')) : null;
    const storedModel = typeof localStorage !== 'undefined' ? localStorage.getItem(settingsKey(p.id, 'model')) : null;
    const storedBaseUrl = typeof localStorage !== 'undefined' ? localStorage.getItem(settingsKey(p.id, 'baseUrl')) : null;
    const legacyEnabled = p.id === 'groq' && typeof localStorage !== 'undefined'
      ? localStorage.getItem('ds.voice.groq.enabled')
      : null;
    /* A model id the provider has since shut down is not a preference any
       more — it is a dead id that fails every request. Drop it and take the
       default, so an upgrade heals itself instead of asking the operator to
       discover Groq's current model list. */
    const retired = p.id === 'groq' && !!storedModel && RETIRED_GROQ_MODELS.has(storedModel.trim());
    if (retired && typeof localStorage !== 'undefined') localStorage.removeItem(settingsKey(p.id, 'model'));
    return {
      ...p,
      model: retired || !storedModel ? p.model : storedModel,
      /* The endpoint is a setting like the model: the operator typed it for
         this key, so a restart must not silently put the default host back. */
      baseUrl: storedBaseUrl ?? p.baseUrl,
      enabled: storedEnabled !== null ? storedEnabled === 'true' : legacyEnabled === 'true' || p.enabled,
    };
  });

purgeLegacySecrets();

/** Settings only. Key presence is read live below, never cached here. */
let providers: Omit<AiProviderConfig, 'hasKey'>[] = loadProviders();
let lastError: AiChatResult['error'] = null;
/** The provider's own words for that error, so Settings can show them. */
let lastErrorDetail: string | null = null;

/**
 * Settings plus live key presence.
 *
 * Presence is asked of `jarvisAi` on every call. It loads asynchronously at
 * boot (Rust IPC, or the dev bridge in a browser preview), so a provider whose
 * key was already saved used to look keyless until somebody re-saved it — the
 * snapshot was taken at module load. Reading it here means the provider list
 * and the request path can never disagree.
 */
export const getProviders = (): AiProviderConfig[] =>
  providers.map((p) => ({ ...p, hasKey: hasJarvisKey(p.id) }));

export const setProviderEnabled = (id: AiProviderId, enabled: boolean) => {
  const p = providers.find((x) => x.id === id);
  if (!p) return;
  p.enabled = enabled;
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(settingsKey(id, 'enabled'), enabled ? 'true' : 'false');
    if (id === 'groq') localStorage.setItem('ds.voice.groq.enabled', enabled ? 'true' : 'false');
  }
};

/**
 * A base URL a key may be sent to: https, a host, no userinfo.
 *
 * Rust enforces the same rule when the key is saved (`normalize_endpoint` in
 * `jarvis_ai.rs`); refusing here first means an unusable URL is reported
 * before the operator's key crosses IPC for nothing.
 */
const isHttpsBaseUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
};

/**
 * Store (or clear, with an empty string) a provider key in the Rust backend.
 *
 * For the custom provider the Base URL is part of the credential: Rust saves
 * it beside the key and pins the key to it, and a key with no saved endpoint
 * fails closed. So the URL is sent with the key, and an empty or non-https one
 * is refused before the call rather than saved into a state chat cannot use.
 */
export const setProviderKey = async (id: AiProviderId, key: string): Promise<void> => {
  const { setJarvisApiKey, clearJarvisApiKey } = await import('./jarvisAi');
  if (!key.trim()) {
    await clearJarvisApiKey(id);
    return;
  }
  const baseUrl = id === 'custom' ? (providers.find((x) => x.id === id)?.baseUrl ?? '').trim() : '';
  if (id === 'custom' && !isHttpsBaseUrl(baseUrl)) {
    throw new Error('Enter an https:// Base URL before saving this key.');
  }
  await setJarvisApiKey(id, key.trim(), baseUrl || undefined);
};

export const setProviderModel = (id: AiProviderId, model: string) => {
  const p = providers.find((x) => x.id === id);
  if (!p) return;
  p.model = model;
  if (typeof localStorage !== 'undefined') localStorage.setItem(settingsKey(id, 'model'), model);
};

/**
 * Model ids the provider itself reported for this key, per provider, this
 * session. Deliberately not persisted: a saved list is exactly how a retired id
 * survives a restart in a dropdown that claims it is supported.
 */
const liveModels: Partial<Record<AiProviderId, string[]>> = {};

/** The picker's list: what the provider said, else the built-in shortlist. */
export const providerModelOptions = (id: AiProviderId): string[] => {
  const live = liveModels[id];
  if (live?.length) return live;
  if (id === 'groq') return GROQ_MODELS;
  const fallback = DEFAULT_PROVIDERS.find((p) => p.id === id);
  return fallback?.model ? [fallback.model] : [];
};

/**
 * Drop a stored model id the provider no longer offers.
 *
 * `RETIRED_GROQ_MODELS` can only name ids that were already dead when the build
 * shipped; the next retirement is by definition absent from it. The live list is
 * the authority, so once it arrives a stored id missing from it is replaced with
 * the provider's own default — instead of sitting in the picker failing every
 * request until somebody notices a label.
 */
const reconcileModel = (id: AiProviderId, offered: string[]): { from: string; to: string } | null => {
  const p = providers.find((x) => x.id === id);
  const current = p?.model.trim() ?? '';
  if (!p || !offered.length || !current || offered.includes(current)) return null;
  const preferred = DEFAULT_PROVIDERS.find((x) => x.id === id)?.model ?? '';
  const next = offered.includes(preferred) ? preferred : offered[0];
  if (!next || next === current) return null;
  setProviderModel(id, next);
  return { from: current, to: next };
};

/**
 * Ask the provider which models the saved key can use.
 *
 * The shortlist in `GROQ_MODELS` is right on the day it is written and wrong
 * within months — Groq retires ids on its own schedule, and a retired id fails
 * every request. `/models` is the only answer that tracks that.
 */
export const refreshProviderModels = async (id: AiProviderId): Promise<{
  ok: boolean;
  models: string[];
  error: AiChatResult['error'];
  detail?: string | null;
  /** Set when a stored id the provider no longer offers was replaced. */
  swapped?: { from: string; to: string } | null;
}> => {
  const p = providers.find((x) => x.id === id);
  if (!p || !hasJarvisKey(id)) return { ok: false, models: [], error: 'invalid_key' };
  const reply = await listJarvisModels({
    providerId: p.id,
    baseUrl: p.baseUrl,
    extraHeaders: p.extraHeaders,
  });
  if (reply.error) {
    return { ok: false, models: [], error: reply.error, detail: reply.detail ?? null };
  }
  liveModels[id] = reply.models;
  /* The list is now the authority: an id it does not mention cannot answer. */
  const swapped = reconcileModel(id, reply.models);
  return { ok: reply.models.length > 0, models: reply.models, error: null, swapped };
};

export const setProviderBaseUrl = (id: AiProviderId, baseUrl: string) => {
  const p = providers.find((x) => x.id === id);
  if (!p) return;
  p.baseUrl = baseUrl;
  if (typeof localStorage !== 'undefined') localStorage.setItem(settingsKey(id, 'baseUrl'), baseUrl);
};

export const getLastError = (): AiChatResult['error'] => lastError;
export const getLastErrorDetail = (): string | null => lastErrorDetail;

const toRef = (p: Omit<AiProviderConfig, 'hasKey'>): JarvisProviderRef => ({
  id: p.id,
  name: p.name,
  baseUrl: p.baseUrl,
  model: p.model,
  priority: p.priority,
  extraHeaders: p.extraHeaders,
});

const idleResult = (error: JarvisChatError, provider: AiProviderId = 'groq', providerName = 'Groq'): AiChatResult => ({
  content: null,
  tool_calls: null,
  provider,
  providerName,
  error,
});

const mapReply = (reply: Awaited<ReturnType<typeof jarvisChat>>, fallbackName: string): AiChatResult | null => {
  if (!reply) return null;
  return {
    content: reply.content,
    tool_calls: reply.tool_calls,
    provider: reply.provider as AiProviderId,
    providerName: reply.provider_name || fallbackName,
    error: reply.error,
    detail: reply.detail ?? null,
  };
};

/** Ping one provider with a tiny prompt — used by Settings → Jarvis AI. */
export const testProvider = async (id: AiProviderId): Promise<{ ok: boolean; error: AiChatResult['error'] }> => {
  const p = providers.find((x) => x.id === id);
  if (!p || !hasJarvisKey(id)) return { ok: false, error: 'invalid_key' };
  // 64, not 5: reasoning models (gpt-oss, o-series) spend the budget on their
  // thinking tokens and return empty content, which reads as a dead connection.
  const result = await aiChatTools(
    [{ role: 'user', content: 'Reply with the single word OK.' }],
    [],
    { maxTokens: 64, timeoutMs: 15000, temperature: 0 },
  );
  return result?.error == null && result?.content
    ? { ok: true, error: null }
    : { ok: false, error: (result?.error ?? lastError) as AiChatResult['error'] };
};

export const resetLastError = () => { lastError = null; lastErrorDetail = null; };

/** Try all enabled providers in priority order. Returns first success. */
export const aiChatTools = async (
  messages: JarvisChatMessage[],
  tools: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[],
  opts?: { maxTokens?: number; timeoutMs?: number; temperature?: number; tool_choice?: 'auto' | 'none' | 'any' | 'required' },
): Promise<AiChatResult | null> => {
  lastError = null;
  lastErrorDetail = null;

  const ordered = providers
    .filter((p) => p.enabled && hasJarvisKey(p.id))
    .sort((a, b) => a.priority - b.priority);

  if (!ordered.length) {
    lastError = 'invalid_key';
    return idleResult('invalid_key');
  }

  const reply = await jarvisChat({
    providers: ordered.map(toRef),
    messages,
    tools,
    maxTokens: opts?.maxTokens,
    temperature: opts?.temperature,
    timeoutMs: opts?.timeoutMs,
    toolChoice: opts?.tool_choice,
  });
  const result = mapReply(reply, ordered[0].name);
  if (!result) {
    // No desktop backend (browser dev build): the assistant stays offline.
    lastError = 'network_error';
    return idleResult('network_error', ordered[0].id, ordered[0].name);
  }
  lastError = result.error;
  lastErrorDetail = result.detail ?? null;
  return result;
};

/** Simple chat (no tools) — same providers, same failover. */
export const aiChat = async (
  messages: JarvisChatMessage[],
  opts?: { maxTokens?: number; timeoutMs?: number; temperature?: number },
): Promise<string | null> => {
  const result = await aiChatTools(messages, [], opts);
  if (!result || result.error) return null;
  return result.content;
};

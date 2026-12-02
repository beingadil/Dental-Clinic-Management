// @vitest-environment jsdom
/**
 * A model id the provider stopped offering must not survive the next `/models`
 * read. The build-time `RETIRED_GROQ_MODELS` set can only name ids already dead
 * on release day; anything retired later is caught here instead — the live list
 * is the authority, and the stored id is replaced with the provider's default.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

/* `hasJarvisKey` is true and the model list is under test control. */
const h = vi.hoisted(() => ({ models: [] as string[] }));

vi.mock('../../src/services/jarvisAi', () => ({
  hasJarvisKey: () => true,
  jarvisChat: async () => null,
  listJarvisModels: async () => ({ models: h.models, error: null }),
  setJarvisApiKey: async () => {},
  clearJarvisApiKey: async () => {},
}));

const loadRouter = async () => {
  vi.resetModules();
  return import('../../src/services/voiceAiRouter');
};

describe('a stored model id the provider no longer offers', () => {
  beforeEach(() => {
    localStorage.clear();
    h.models = [];
  });

  it('is replaced with the default once the live list does not contain it', async () => {
    /* An id invented after this build shipped, so the retired-id set cannot
       know about it — exactly the case the hardcoded list misses. */
    localStorage.setItem('ds.ai.groq.model', 'qwen/qwen9-unknown');
    h.models = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
    const { refreshProviderModels, getProviders } = await loadRouter();
    const found = await refreshProviderModels('groq');
    expect(found.swapped).toEqual({ from: 'qwen/qwen9-unknown', to: 'openai/gpt-oss-120b' });
    expect(getProviders().find((p) => p.id === 'groq')?.model).toBe('openai/gpt-oss-120b');
    expect(localStorage.getItem('ds.ai.groq.model')).toBe('openai/gpt-oss-120b');
  });

  it('is kept when the provider still lists it', async () => {
    localStorage.setItem('ds.ai.groq.model', 'openai/gpt-oss-20b');
    h.models = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
    const { refreshProviderModels, getProviders } = await loadRouter();
    const found = await refreshProviderModels('groq');
    expect(found.swapped).toBeNull();
    expect(getProviders().find((p) => p.id === 'groq')?.model).toBe('openai/gpt-oss-20b');
  });

  it('is left alone when the provider returns no list at all', async () => {
    localStorage.setItem('ds.ai.custom.model', 'my-gateway-model');
    const { refreshProviderModels, getProviders } = await loadRouter();
    const found = await refreshProviderModels('custom');
    expect(found.swapped).toBeNull();
    expect(getProviders().find((p) => p.id === 'custom')?.model).toBe('my-gateway-model');
  });

  it('falls back to the first offered id when the default is gone too', async () => {
    localStorage.setItem('ds.ai.groq.model', 'llama-3.3-70b-versatile');
    h.models = ['qwen/qwen3.8-27b'];
    const { refreshProviderModels, getProviders } = await loadRouter();
    const found = await refreshProviderModels('groq');
    expect(found.swapped).toEqual({ from: 'openai/gpt-oss-120b', to: 'qwen/qwen3.8-27b' });
    expect(getProviders().find((p) => p.id === 'groq')?.model).toBe('qwen/qwen3.8-27b');
  });
});

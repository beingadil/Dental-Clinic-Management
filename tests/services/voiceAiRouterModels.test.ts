// @vitest-environment jsdom
/**
 * A stored model id the provider has already shut down is not a preference —
 * it answers `400 model_not_found` on every request. Groq retired
 * `llama-3.1-8b-instant` and `llama-3.3-70b-versatile` on 2026-08-16, so a
 * build that saved either one must heal it on the next launch instead of
 * telling the operator their model "isn't accepted" forever.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

/* The router asks the backend for key presence at import time; in jsdom there
   is no backend, and the dev bridge would try to fetch a URL that is not
   listening. Presence is irrelevant to the model ids under test. */
vi.mock('../../src/services/jarvisAi', () => ({
  hasJarvisKey: () => false,
  jarvisChat: async () => null,
  setJarvisApiKey: async () => {},
  clearJarvisApiKey: async () => {},
}));

const loadRouter = async () => {
  vi.resetModules();
  return import('../../src/services/voiceAiRouter');
};

describe('stored provider model ids', () => {
  beforeEach(() => localStorage.clear());

  it('drops the retired Llama 3.3 id and takes the supported default', async () => {
    localStorage.setItem('ds.ai.groq.model', 'llama-3.3-70b-versatile');
    const { getProviders, GROQ_MODELS } = await loadRouter();
    const groq = getProviders().find((p) => p.id === 'groq');
    expect(groq?.model).toBe(GROQ_MODELS[0]);
    expect(localStorage.getItem('ds.ai.groq.model')).toBeNull();
  });

  it('drops the retired Llama 3.1 id as well', async () => {
    localStorage.setItem('ds.ai.groq.model', 'llama-3.1-8b-instant');
    const { getProviders } = await loadRouter();
    expect(getProviders().find((p) => p.id === 'groq')?.model).toBe('openai/gpt-oss-120b');
  });

  it('keeps a model the operator chose deliberately', async () => {
    localStorage.setItem('ds.ai.groq.model', 'openai/gpt-oss-20b');
    const { getProviders } = await loadRouter();
    expect(getProviders().find((p) => p.id === 'groq')?.model).toBe('openai/gpt-oss-20b');
  });

  it('never touches a custom endpoint model', async () => {
    localStorage.setItem('ds.ai.custom.model', 'llama-3.1-8b-instant');
    const { getProviders } = await loadRouter();
    expect(getProviders().find((p) => p.id === 'custom')?.model).toBe('llama-3.1-8b-instant');
  });
});

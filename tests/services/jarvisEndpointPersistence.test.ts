// @vitest-environment jsdom
/**
 * RB-05 / J-21: a custom provider's Base URL is part of its credential.
 *
 * The URL used to live only in module memory (`setProviderBaseUrl` mutated the
 * provider object), so after a restart the page fell back to the placeholder
 * host while Rust held the key. Saving a key also called `jarvis_ai_set_key`
 * without the URL, leaving a custom-endpoint key with no saved endpoint at
 * all — and `effective_base_url` fails closed in that case, so chat could
 * never succeed.
 *
 * These probes pin the frontend half of the fix:
 *   - the configured URL is sent with the key to `jarvis_ai_set_key`;
 *   - the URL is persisted, so a fresh module load (a restart) re-reads it and
 *     it is what the next save sends;
 *   - an empty or non-https URL is refused before the IPC call.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }));

const loadRouter = async () => {
  vi.resetModules();
  return import('../../src/services/voiceAiRouter');
};

const savedKeyCalls = () =>
  h.invoke.mock.calls.filter(([command]) => command === 'jarvis_ai_set_key');

describe('custom provider endpoint', () => {
  beforeEach(() => {
    localStorage.clear();
    h.invoke.mockReset();
    h.invoke.mockImplementation(async (command: string) => {
      if (command === 'jarvis_ai_keys_present') return [];
      if (command === 'jarvis_ai_set_key') return true;
      return undefined;
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('is sent with the key so jarvis_ai_set_key stores the endpoint', async () => {
    const { setProviderBaseUrl, setProviderKey } = await loadRouter();

    setProviderBaseUrl('custom', 'https://gateway.example/v1');
    await setProviderKey('custom', 'sk-live');

    expect(savedKeyCalls()).toEqual([
      [
        'jarvis_ai_set_key',
        { providerId: 'custom', key: 'sk-live', baseUrl: 'https://gateway.example/v1' },
      ],
    ]);
  });

  it('survives a restart: a fresh module load re-reads it and sends it again', async () => {
    const first = await loadRouter();
    first.setProviderBaseUrl('custom', 'https://gateway.example/v1');

    // A restart: module state is gone, only storage remains.
    const second = await loadRouter();
    expect(localStorage.getItem('ds.ai.custom.baseUrl')).toBe('https://gateway.example/v1');
    expect(second.getProviders().find((p) => p.id === 'custom')?.baseUrl)
      .toBe('https://gateway.example/v1');

    await second.setProviderKey('custom', 'sk-live');
    expect(savedKeyCalls()[0]?.[1]).toMatchObject({
      providerId: 'custom',
      baseUrl: 'https://gateway.example/v1',
    });
  });

  it.each(['', '   ', 'http://gateway.example/v1', 'gateway.example/v1'])(
    'is refused before the call when it is not an https URL: %j',
    async (url) => {
      const { setProviderBaseUrl, setProviderKey } = await loadRouter();

      setProviderBaseUrl('custom', url);
      await expect(setProviderKey('custom', 'sk-live')).rejects.toThrow(/https/i);

      expect(savedKeyCalls()).toEqual([]);
    },
  );

  it('is not required for the built-in providers', async () => {
    const { setProviderKey } = await loadRouter();

    await setProviderKey('groq', 'gsk-live');

    expect(savedKeyCalls()).toEqual([
      ['jarvis_ai_set_key', { providerId: 'groq', key: 'gsk-live', baseUrl: undefined }],
    ]);
  });
});

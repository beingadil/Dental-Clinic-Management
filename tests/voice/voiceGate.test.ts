import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The reachability probe belongs to Rust now.
 *
 * The webview used to `fetch('https://api.groq.com/...')` itself, which is why
 * the production CSP had to allow direct provider egress from any script in
 * the page. After the CSP tightening the page may not talk to the provider at
 * all: the keyless `jarvis_probe` command sends the request from Rust and the
 * page only learns the boolean. These tests pin that split - a fetch here
 * would be a silent CSP violation in production.
 *
 * The Rust probe is pinned to the Groq host, so it may only decide the gate
 * when Groq is the provider the assistant would actually call (J-23): a
 * network that blocks Groq but allows OpenRouter/custom must not hide the orb.
 */
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const configured = vi.hoisted(() => ({ providers: [] as Array<{ id: string; enabled: boolean; hasKey: boolean; priority: number }> }));
vi.mock('../../src/services/voiceAiRouter', () => ({ getProviders: () => configured.providers }));

import { invoke } from '@tauri-apps/api/core';
import { probeAssistantTransport, shouldProbeGroq, _resetProbeCacheForTests } from '../../src/services/voiceGate';

const invokeMock = vi.mocked(invoke);
const provider = (id: string, priority: number, enabled = true, hasKey = true) =>
  ({ id, enabled, hasKey, priority });

describe('voice online gate', () => {
  beforeEach(() => {
    _resetProbeCacheForTests();
    invokeMock.mockReset();
    configured.providers = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    _resetProbeCacheForTests();
  });

  it('asks the keyless Rust probe instead of fetching the provider from the page', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    invokeMock.mockResolvedValue(true);

    expect(await probeAssistantTransport()).toBe(true);

    expect(invokeMock).toHaveBeenCalledWith('jarvis_probe');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('treats a false answer from the probe as offline', async () => {
    invokeMock.mockResolvedValue(false);
    expect(await probeAssistantTransport()).toBe(false);
  });

  it('treats a probe error (no IPC, transport failure) as offline', async () => {
    invokeMock.mockRejectedValue(new Error('ipc unavailable'));
    expect(await probeAssistantTransport()).toBe(false);
  });

  it('caches the probe briefly instead of re-asking on every keystroke', async () => {
    invokeMock.mockResolvedValue(true);
    expect(await probeAssistantTransport()).toBe(true);
    expect(await probeAssistantTransport()).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('does not let a blocked Groq host hide the assistant when OpenRouter is configured', async () => {
    configured.providers = [provider('openrouter', 1)];
    invokeMock.mockResolvedValue(false);

    expect(await probeAssistantTransport()).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('which provider the probe speaks for', () => {
  it('probes when Groq is the provider that will be used', () => {
    expect(shouldProbeGroq([provider('groq', 1), provider('openrouter', 2)])).toBe(true);
  });

  it('does not probe when another enabled provider with a key outranks Groq', () => {
    expect(shouldProbeGroq([provider('groq', 2, false), provider('openrouter', 1)])).toBe(false);
    expect(shouldProbeGroq([provider('openrouter', 1)])).toBe(false);
  });

  it('still probes when nothing is configured (generic online check)', () => {
    expect(shouldProbeGroq([])).toBe(true);
    expect(shouldProbeGroq([provider('groq', 1, true, false)])).toBe(true);
  });
});

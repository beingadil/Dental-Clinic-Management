/**
 * LLM transport + key custody — static source scan.
 *
 * AGENTS.md: "Keep all LLM API calls and API keys strictly inside Rust
 * commands. Never expose LLM keys in React." The frontend used to POST to Groq
 * itself with a key read from localStorage, which broke that rule in two ways
 * at once. These probes fail if either half comes back:
 *
 *   · the page cannot send a provider request or carry an Authorization header;
 *   · the page cannot read or write a key in localStorage;
 *   · the Rust module owns the request, the key file and the UI-action event.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

/** Files that make up the assistant's transport. */
const CLIENT_FILES = [
  'services/voiceGroq.ts',
  'services/voiceAiRouter.ts',
  'services/voiceGroqStt.ts',
  'services/jarvisAi.ts',
];

describe('the page does not call an LLM provider', () => {
  it.each(CLIENT_FILES)('%s performs no fetch and sets no bearer token', (rel) => {
    const text = readSrc(rel);
    expect(/\bfetch\s*\(/.test(text), `${rel} must not call fetch()`).toBe(false);
    expect(/Authorization/.test(text), `${rel} must not build an Authorization header`).toBe(false);
    expect(/Bearer\s/.test(text), `${rel} must not carry a bearer token`).toBe(false);
  });

  it('requests the model through the Tauri command', () => {
    const client = readSrc('services/jarvisAi.ts');
    expect(client).toContain("invoke<JarvisChatReply>('jarvis_chat'");
    expect(client).toContain("invoke<string[]>('jarvis_ai_keys_present'");
    expect(client).toContain("'jarvis_transcribe'");
  });
});

describe('the page does not store a key', () => {
  it('never reads or writes a provider key in localStorage', () => {
    for (const rel of CLIENT_FILES) {
      const text = readSrc(rel);
      expect(/localStorage\.getItem\([^)]*\.key/i.test(text),
        `${rel} must not read a key from localStorage`).toBe(false);
      expect(/localStorage\.setItem\([^)]*\.key/i.test(text),
        `${rel} must not write a key to localStorage`).toBe(false);
    }
  });

  it('reports key presence, never the value', () => {
    const client = readSrc('services/jarvisAi.ts');
    expect(client).toContain('jarvis_ai_keys_present');
    expect(client).toContain('hasJarvisKey');
    // A command that returned keys would need a field to hold one.
    expect(/invoke<[^>]*key[^>]*>/i.test(client)).toBe(false);
  });
});

describe('Rust owns the request, the key and the UI event', () => {
  const rust = readFileSync(
    fileURLToPath(new URL('../../src-tauri/src/jarvis_ai.rs', import.meta.url)),
    'utf8',
  );
  const lib = readFileSync(
    fileURLToPath(new URL('../../src-tauri/src/lib.rs', import.meta.url)),
    'utf8',
  );

  it('declares the chat, key and transcription commands', () => {
    for (const command of ['jarvis_ai_set_key', 'jarvis_ai_clear_key', 'jarvis_ai_keys_present', 'jarvis_chat', 'jarvis_transcribe']) {
      expect(rust).toContain(command);
      expect(lib).toContain(`jarvis_ai::${command}`);
    }
  });

  it('posts to the provider from Rust with the stored key', () => {
    expect(rust).toContain('chat/completions');
    expect(rust).toContain('Bearer {key}');
    expect(rust).toContain('jarvis-ai.json');
  });

  it('emits jarvis-ui-action for UI tool calls', () => {
    expect(rust).toContain('"jarvis-ui-action"');
    expect(rust).toContain('"navigate"');
    expect(rust).toContain('"fill_form"');
  });
});

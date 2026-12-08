/**
 * Groq backchannel for the assistant — a thin facade over the Rust transport.
 *
 * NEVER ships a key and never holds one: `src-tauri/src/jarvis_ai.rs` stores it
 * on disk and performs the request. Removing the key (Settings → Jarvis AI →
 * Clear) kills Groq immediately.
 */
import {
  hasJarvisKey,
  type JarvisChatMessage,
} from './jarvisAi';

const ENABLED = 'ds.voice.groq.enabled';

export const GROQ_PROVIDER = {
  id: 'groq',
  name: 'Groq',
  baseUrl: 'https://api.groq.com/openai/v1',
  model: 'openai/gpt-oss-120b',
  priority: 1,
  extraHeaders: {},
};

export const groqKeyPresent = (): boolean => hasJarvisKey('groq');

export const groqEnabled = (): boolean =>
  groqKeyPresent() && (typeof localStorage === 'undefined' || localStorage.getItem(ENABLED) !== 'false');

export type GroqChatMessage = JarvisChatMessage;

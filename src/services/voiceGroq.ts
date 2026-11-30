/**
 * Groq backchannel for the assistant — a thin facade over the Rust transport.
 *
 * NEVER ships a key and never holds one: `src-tauri/src/jarvis_ai.rs` stores it
 * on disk and performs the request. Removing the key (Settings → Jarvis AI →
 * Clear) kills Groq immediately.
 */
import {
  clearJarvisApiKey,
  hasJarvisKey,
  jarvisChat,
  setJarvisApiKey,
  transcribeAudio,
  type JarvisChatMessage,
  type JarvisToolCall,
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

export const setGroqKey = (key: string): Promise<void> => setJarvisApiKey('groq', key);
export const clearGroqKey = (): Promise<void> => clearJarvisApiKey('groq');

export type GroqChatMessage = JarvisChatMessage;

/** Tool-calling variant returning the raw assistant message (may include tool_calls). */
export async function groqChatTools(
  messages: GroqChatMessage[],
  tools: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[],
  opts?: { maxTokens?: number; timeoutMs?: number; tool_choice?: 'auto' | 'none' | 'any'; temperature?: number },
): Promise<{ content: string | null; tool_calls?: JarvisToolCall[] } | null> {
  const reply = await jarvisChat({
    providers: [GROQ_PROVIDER],
    messages,
    tools,
    maxTokens: opts?.maxTokens,
    temperature: opts?.temperature,
    timeoutMs: opts?.timeoutMs,
    toolChoice: opts?.tool_choice,
  });
  if (!reply || reply.error) return null;
  return { content: reply.content, tool_calls: reply.tool_calls ?? undefined };
}

export async function groqChat(
  messages: GroqChatMessage[],
  opts?: { maxTokens?: number; timeoutMs?: number },
): Promise<string | null> {
  const reply = await jarvisChat({
    providers: [GROQ_PROVIDER],
    messages,
    tools: [],
    maxTokens: opts?.maxTokens,
    timeoutMs: opts?.timeoutMs,
  });
  return reply?.error ? null : (reply?.content ?? null);
}

/** Whisper transcription, uploaded by Rust with the stored key. */
export const transcribeWithGroq = (audioBase64: string, mime: string): Promise<string | null> =>
  transcribeAudio(audioBase64, mime);

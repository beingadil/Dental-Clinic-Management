/**
 * J-10 remainder - the TTS sink's patient-name mask has to be fed.
 *
 * `redactVoiceText` already accepts `patientNames`, but `speak()` never passed
 * them on, so the last line of defence was never armed. This pins the plumbing:
 * whatever names the caller supplies reach the text that is spoken.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class SpeechSynthesisStub {
  speak = vi.fn();
  cancel = vi.fn();
  getVoices = vi.fn(() => []) as unknown as () => SpeechSynthesisVoice[];
}

class UtteranceStub {
  text: string;
  rate = 1;
  voice: unknown = null;
  onend: unknown = null;
  onerror: unknown = null;
  constructor(text: string) {
    this.text = text;
  }
}

const synth = (): SpeechSynthesisStub => (globalThis as any).window.speechSynthesis as SpeechSynthesisStub;

beforeEach(() => {
  (globalThis as any).window = { speechSynthesis: new SpeechSynthesisStub() };
  (globalThis as any).SpeechSynthesisUtterance = UtteranceStub;
});

afterEach(() => {
  delete (globalThis as any).window;
  delete (globalThis as any).SpeechSynthesisUtterance;
});

import { speak } from '../../src/services/voiceUtterance';

describe('the TTS sink receives the patient names in context (J-10)', () => {
  it('masks caller-supplied patient names before speaking', () => {
    expect(speak('Ali Khan needs a crown', { patientNames: ['Ali Khan'] })).toBe(true);

    const utterance = synth().speak.mock.calls[0][0] as UtteranceStub;
    expect(utterance.text).not.toContain('Ali Khan');
    expect(utterance.text).toContain('█');
  });

  it('still speaks when no names are supplied', () => {
    expect(speak('Balance is PKR 500', {})).toBe(true);
    expect((synth().speak.mock.calls[0][0] as UtteranceStub).text).toContain('PKR 500');
  });
});

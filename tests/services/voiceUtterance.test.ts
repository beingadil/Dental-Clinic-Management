import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class SpeechSynthesisStub {
  speak = vi.fn();
  cancel = vi.fn();
  getVoices = vi.fn(() => [
    { voiceURI: 'uri-1', lang: 'en-PK', name: 'PK Voice' },
    { voiceURI: 'uri-2', lang: 'en-US', name: 'US Voice' },
  ]) as unknown as () => SpeechSynthesisVoice[];
}

beforeEach(() => {
  (globalThis as any).window = { speechSynthesis: new SpeechSynthesisStub() };
});

afterEach(() => {
  delete (globalThis as any).window;
});

import { clampRate, isSpeechSynthesisAvailable, pickVoice, cancelSpeech, speak, spokenSummary } from '../../src/services/voiceUtterance';

describe('voice utterance plumbing', () => {
  it('knows speech is available only when window.speechSynthesis exists', () => {
    expect(isSpeechSynthesisAvailable()).toBe(true);
    delete (globalThis as any).window.speechSynthesis;
    expect(isSpeechSynthesisAvailable()).toBe(false);
  });

  it('clamps rate within 0.5–2 and defaults to 1', () => {
    expect(clampRate(undefined)).toBe(1);
    expect(clampRate(9)).toBe(2);
    expect(clampRate(0)).toBe(0.5);
  });

  it('picks preferred URI, then locale prefix, then any English voice', () => {
    const voices = (globalThis as any).window.speechSynthesis.getVoices();
    expect(pickVoice(voices, 'uri-1')?.voiceURI).toBe('uri-1');
    expect(pickVoice(voices, undefined, 'en-PK')?.voiceURI).toBe('uri-1');
    expect(pickVoice(voices, undefined, 'fr-FR')?.voiceURI).toBe('uri-1'); // falls back to en-*
    expect(pickVoice(voices, undefined, 'de-DE')?.voiceURI).not.toBeUndefined();
  });

  it('speak returns false and does not throw without speechSynthesis', () => {
    delete (globalThis as any).window.speechSynthesis;
    expect(speak('hello')).toBe(false);
    expect(() => cancelSpeech()).not.toThrow();
  });
});

describe('spoken summary', () => {
  it('leaves a one-sentence answer alone', () => {
    expect(spokenSummary('Arif Dental Clinic owes PKR 726,000.')).toBe('Arif Dental Clinic owes PKR 726,000.');
  });

  it('speaks the headline and leaves the rows on the screen', () => {
    const spoken = spokenSummary('Outstanding for Arif Dental Clinic:\n- INV-0316 PKR 350,000\n- INV-0317 PKR 200,000');
    expect(spoken).toBe('Outstanding for Arif Dental Clinic. The rest is on screen.');
    expect(spoken).not.toContain('INV-0316');
  });

  it('does the same for a list packed into one line with semicolons', () => {
    const spoken = spokenSummary('Outstanding invoices (11 total): INV-0316: PKR 350,000; INV-0314: PKR 300,000; INV-0070: PKR 20,000');
    expect(spoken).toBe('Outstanding invoices (11 total): INV-0316: PKR 350,000. The rest is on screen.');
    expect(spoken).not.toContain('INV-0314');
  });

  it('keeps the figure of the top row on a ranking', () => {
    const spoken = spokenSummary('Arif  Dental  Clinic: PKR 726,000 Dr; Digital Dental Solution: PKR 552,500 Dr; Dr Ayyan: PKR 239,000 Dr');
    expect(spoken).toBe('Arif Dental Clinic: PKR 726,000 Dr. The rest is on screen.');
  });

  it('drops markup, extra sentences and anything past the limit', () => {
    expect(spokenSummary('**Priority** set to urgent.')).toBe('Priority set to urgent.');
    expect(spokenSummary('First point. Second point. Third point.')).toBe('First point. Second point. The rest is on screen.');
    expect(spokenSummary('word '.repeat(80)).length).toBeLessThan(300);
  });
});

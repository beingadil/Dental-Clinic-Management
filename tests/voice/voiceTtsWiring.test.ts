/**
 * J-10 remainder - VoiceShell feeds the TTS sink the names it has in context
 * (static scan). The clinic-context snapshot maps patientNames from the cases;
 * VoiceShell holds those same cases, so it derives the mask list from them and
 * passes it to every speak() call.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const shell = readFileSync(
  fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
  'utf8',
);

describe('VoiceShell arms the TTS patient-name mask (J-10)', () => {
  it('derives the names from the cases in context', () => {
    const start = shell.indexOf('const patientNamesForSpeech');
    expect(start).toBeGreaterThan(-1);
    const end = shell.indexOf(');', start);
    const memo = shell.slice(start, end);
    expect(memo).toContain('cases');
    expect(memo).toContain('patient_name');
  });

  it('passes them to every speak() call', () => {
    const speakCalls = [...shell.matchAll(/\bspeak\((?:shownText|text), \{/g)];
    expect(speakCalls.length).toBe(2);
    const forwarded = [...shell.matchAll(/patientNames: patientNamesForSpeech/g)];
    expect(forwarded.length).toBe(speakCalls.length);
  });
});

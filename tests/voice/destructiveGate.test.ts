/**
 * Destructive red gate + submit latch (audit J-02 / J-07) — static source scan.
 *
 * The red gate must authorize exactly one thing: the token the operator
 * explicitly submits for the command on the card. It used to accept a spoken
 * token and to read the persisted token box (or the main query) on every
 * submission, so a stale token turned any later sentence into execution, and
 * the dedicated Confirm button could not confirm at all. There was also no
 * re-entrancy latch: two transcripts in one tick both saw the same pending
 * command and ran it twice.
 *
 * Read as text (deterministic, no module execution) like voiceWriteGate: the
 * gate is one branch inside a large React component.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

const shell = readSrc('components/voice/VoiceShell.tsx');

const submitStart = shell.indexOf('const submit = async');
const destructiveStart = shell.indexOf("pendingRisk === 'destructive'", submitStart);
const destructiveEnd = shell.indexOf("pendingRisk === 'write'", destructiveStart);
const destructiveBranch = shell.slice(destructiveStart, destructiveEnd);

describe('the destructive red gate', () => {
  it('has a destructive confirmation branch in submit()', () => {
    expect(submitStart).toBeGreaterThan(-1);
    expect(destructiveStart).toBeGreaterThan(submitStart);
    expect(destructiveBranch.length).toBeGreaterThan(0);
  });

  it('never reads the persisted token box or the main query', () => {
    expect(destructiveBranch).not.toContain('typedConfirm');
    expect(destructiveBranch).not.toMatch(/\bquery\b/);
  });

  it('has no spoken-token shortcut and no typedMatch() fallback', () => {
    expect(destructiveBranch).not.toContain('spokenOk');
    expect(destructiveBranch).not.toContain('typedMatch');
    // The token is compared against the text submitted in this call.
    expect(destructiveBranch).toMatch(/norm\(text\)/);
  });

  it('rejects voice-origin submissions', () => {
    expect(destructiveBranch).toContain("origin !== 'voice'");
  });

  it('routes every speech path through submit with the voice origin', () => {
    // Always-on VAD path…
    expect(shell).toMatch(/submitRef\.current\(text, 'voice'\)/);
    // …and both push-to-talk transcription paths.
    const voiceCalls = [...shell.matchAll(/void submit\((?:text|transcript), 'voice'\)/g)];
    expect(voiceCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('passes the token box value explicitly from the input and the button', () => {
    expect(shell).toMatch(/submit\(typedConfirm, 'typed'\)/);
    expect(shell).toMatch(/submit\(typedConfirm, 'button'\)/);
  });

  it('advertises the typed token only (voice cannot confirm)', () => {
    // The old UI told the operator to *say* the token and showed a “Spoken:” hint.
    expect(shell).not.toMatch(/Spoken:\s*“\{expectTyped\}”/);
    expect(shell).not.toMatch(/Say “\{expectTyped\}”/);
  });
});

describe('a token never outlives its command', () => {
  const queueWriteBlock = shell.slice(
    shell.indexOf('const queueWrite ='),
    shell.indexOf('/** A plan is one card'),
  );
  const cancelBlock = shell.slice(
    shell.indexOf('const cancelPending ='),
    shell.indexOf('const findCaseByNumber'),
  );

  it('queueWrite clears the token when a new command is parked', () => {
    expect(queueWriteBlock).toContain("setTypedConfirm('')");
  });

  it('cancelPending clears the token with the command', () => {
    expect(cancelBlock).toContain("setTypedConfirm('')");
  });
});

describe('submission latch (J-07)', () => {
  it('guards submit with a synchronous ref latch, not only React state', () => {
    expect(shell).toMatch(/const submitLatch = useRef\(false\)/);
    const head = shell.slice(submitStart, submitStart + 400);
    expect(head).toContain('submitLatch.current');
    expect(head).toContain('return;');
  });

  it('sets the latch before the first write and releases it in finally', () => {
    const setAt = shell.indexOf('submitLatch.current = true', submitStart);
    const firstWrite = shell.indexOf('await executeWrite', submitStart);
    expect(setAt).toBeGreaterThan(submitStart);
    expect(firstWrite).toBeGreaterThan(setAt);
    expect(shell).toMatch(/finally\s*\{\s*submitLatch\.current = false;\s*\}/);
  });

  it('reads and clears the pending command through a ref', () => {
    expect(shell).toMatch(/const pendingRef = useRef<WriteCommand \| null>\(null\)/);
    const cleared = destructiveBranch.indexOf('pendingRef.current = null');
    const ran = destructiveBranch.indexOf('await executeWrite');
    expect(cleared).toBeGreaterThan(-1);
    expect(cleared).toBeLessThan(ran);
  });

  it('sets busy in the destructive branch too', () => {
    expect(destructiveBranch).toContain('setBusy(true)');
  });
});

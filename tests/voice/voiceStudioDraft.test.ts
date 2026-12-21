/**
 * A multi-step draft must be visible where it is confirmed (audit J-11).
 *
 * The Studio (the expanded console) only rendered a confirmation card for a
 * single pending write (`hasPending={!!pending}`), while a multi-write draft
 * lived in `pendingDraft`. So with Studio open the plan was displayed nowhere,
 * yet typing "confirm" applied every step. The draft card now shows in both
 * surfaces, and a plan can only be applied after the card for it was shown.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const shell = readFileSync(
  fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
  'utf8',
);

describe('the draft card reaches the Studio', () => {
  it('counts a draft as pending for the expanded console', () => {
    expect(shell).toContain('hasPending={!!pending || !!pendingDraft}');
  });

  it('shows the whole plan, step by step, on the card', () => {
    // The card body is `answer`, which queueDraft sets to draft.summary, and
    // makeDraft's summary lists every step.
    expect(shell).toMatch(/setAnswer\(draft\.summary\)/);
  });
});

describe('a plan cannot be applied blind', () => {
  it('remembers which draft was actually on screen', () => {
    expect(shell).toMatch(/draftCardShown\.current = open && pendingDraft \? pendingDraft\.summary : null;/);
  });

  it('refuses the yes branch when the shown card is not this draft', () => {
    const start = shell.indexOf('if (pendingDraftRef.current) {');
    expect(start).toBeGreaterThan(-1);
    const block = shell.slice(start, shell.indexOf('revisionRef.current = draft.summary', start));
    const guard = block.indexOf('draftCardShown.current !== draft.summary');
    const apply = block.indexOf('for (const step of draft.steps)');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(apply);
  });
});

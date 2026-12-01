/**
 * Multi-step drafts — phase 3.
 *
 * One sentence can ask for more than one change ("move DS-0001 to ready and
 * mark it urgent"). The tool-calling loop may answer with more than one write
 * tool call; instead of applying the first and silently dropping the rest, it
 * hands the shell one draft: an ordered list of steps that is confirmed once
 * and then applied in order, with every step's outcome reported on the same
 * card.
 *
 * Nothing here executes anything. This module is the shape of the proposal and
 * the sentence that reports what happened to it.
 */
import type { WriteCommand } from './voiceWrite';

export interface VoiceDraftStep {
  /** What the step will do, in the operator's words. */
  summary: string;
  pending: WriteCommand;
}

export interface VoiceDraft {
  /** Card heading: what the whole draft does. */
  summary: string;
  steps: VoiceDraftStep[];
}

/** One step is just a normal write — a plan needs at least two. */
export const MIN_DRAFT_STEPS = 2;

/** Build a draft from collected steps, or null when there is nothing to plan. */
export const makeDraft = (steps: VoiceDraftStep[]): VoiceDraft | null => {
  const clean = steps.filter((s) => !!s.summary && !!s.pending);
  if (clean.length < MIN_DRAFT_STEPS) return null;
  return {
    summary: `${clean.length} steps: ${clean.map((s) => s.summary).join(' → ')}`,
    steps: clean,
  };
};

export interface DraftStepOutcome {
  summary: string;
  ok: boolean;
  error: string | null;
}

/**
 * One card's worth of reporting: every step that ran and how it ended.
 *
 * Steps after a failure are not run (a later step may depend on an earlier one),
 * so the count of what did not run is reported rather than implied.
 */
export const draftOutcomeText = (outcomes: DraftStepOutcome[], planned: number): string => {
  if (!outcomes.length) return 'Nothing was applied — the plan had no steps.';
  const lines = outcomes.map((o, i) =>
    `${i + 1}. ${o.ok ? '✓' : '✗'} ${o.summary}${o.ok ? '' : ` — ${o.error || 'did not apply'}`}`);
  const notRun = Math.max(0, planned - outcomes.length);
  const tail = notRun > 0 ? `\nStopped after step ${outcomes.length}; ${notRun} step(s) not run.` : '';
  const applied = outcomes.filter((o) => o.ok).length;
  const head = applied === planned ? `Applied all ${planned} steps` : `Applied ${applied} of ${planned} steps`;
  return `${head}:\n${lines.join('\n')}${tail}`;
};

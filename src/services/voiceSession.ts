/**
 * Short-lived conversation state for Jarvis.
 *
 * The planner is stateless; operators are not. "And last month?", "same
 * clinic", "make it 5,000 instead" only mean something against what was just
 * said, so the last few exchanges and the references they established are kept
 * here and handed to the model on the next turn.
 *
 * In-memory on purpose: this is a working session, not history. The durable
 * record of what the assistant *did* lives in the audit trail.
 */

export interface VoiceSessionTurn {
  question: string;
  answer: string;
}

export interface VoiceSessionEntities {
  clinic?: string;
  caseNumber?: string;
  invoiceNumber?: string;
  month?: string;
}

const MAX_TURNS = 6;
const ANSWER_CLIP = 200;

/** One id per request, carried planner → tool → gate → audit. */
export const newTraceId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

let turns: VoiceSessionTurn[] = [];
let entities: VoiceSessionEntities = {};

const clip = (text: string, max: number): string => {
  const oneLine = (text || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
};

/** Record one completed exchange (question + the answer the operator saw). */
export const recordTurn = (question: string, answer: string): void => {
  const q = clip(question, 200);
  if (!q) return;
  turns = [...turns, { question: q, answer: clip(answer, ANSWER_CLIP) }].slice(-MAX_TURNS);
};

/** Remember the things a follow-up sentence is likely to point at. */
export const noteEntities = (patch: VoiceSessionEntities): void => {
  const next: VoiceSessionEntities = { ...entities };
  for (const [key, value] of Object.entries(patch) as [keyof VoiceSessionEntities, string | undefined][]) {
    const v = (value || '').trim();
    if (v) next[key] = v;
  }
  entities = next;
};

export const currentEntities = (): VoiceSessionEntities => ({ ...entities });

export const resetSession = (): void => {
  turns = [];
  entities = {};
};

/** Prompt block for the planner: recent exchanges plus the live references. */
export const sessionPrompt = (): string => {
  if (!turns.length && !Object.keys(entities).length) return '';
  const refs = [
    entities.clinic ? `clinic "${entities.clinic}"` : '',
    entities.caseNumber ? `case ${entities.caseNumber}` : '',
    entities.invoiceNumber ? `invoice ${entities.invoiceNumber}` : '',
    entities.month ? `month ${entities.month}` : '',
  ].filter(Boolean);

  const history = turns.length
    ? turns.map((t) => `- "${t.question}" → "${t.answer}"`).join('\n')
    : '';

  const guidance = 'A short follow-up ("and last month?", "same clinic", "make it 5,000") refers to what was just said — reuse it instead of asking again, and pass it as tool arguments.';
  const references = refs.length ? `\n\nActive references: ${refs.join(', ')}.` : '';
  return `\n\n## This conversation\n${history}${references}\n\n${guidance}`;
};

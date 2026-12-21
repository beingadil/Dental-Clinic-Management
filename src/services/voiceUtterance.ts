/**
 * Deterministic, offline speech output for the assistant.
 *
 * Every string spoken aloud goes through `redactVoiceText` first, then
 * `spokenSummary`: the panel shows the whole answer, speech says the answer.
 * This module only owns the speechSynthesis plumbing, so it can be exercised
 * under node/jsdom without a browser.
 */
import { redactVoiceText } from './voiceRedaction';

export interface SpeakOptions {
  rate?: number;
  voiceUri?: string;
  locale?: string;
  allowClinicalDetail?: boolean;
  /**
   * Known patient names in context, masked before anything is spoken (J-10).
   * Names are not pattern-matchable, so the caller supplies them; this is the
   * last line of defence when a tool text slips through.
   */
  patientNames?: string[];
  onEnd?: () => void;
  onError?: (err: unknown) => void;
}

export const isSpeechSynthesisAvailable = (): boolean =>
  typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined';

export const clampRate = (rate: number | undefined): number =>
  Math.min(2, Math.max(0.5, typeof rate === 'number' && !Number.isNaN(rate) ? rate : 1));

/** Longest reply read aloud, in characters. The panel keeps the full answer. */
const SPOKEN_LIMIT = 240;

/** Said when speech left the rows out. */
const DETAIL_POINTER = 'The rest is on screen.';

/** Markup is for the eye; speech only needs the words. */
const speakableLines = (text: string): string[] =>
  (text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('|') && !/^[-:|\s]+$/.test(line))
    .map((line) =>
      line
        .replace(/^#{1,6}\s*/, '')
        .replace(/^(?:[-*•–]|\d+[.)])\s+/, '')
        .replace(/[*_`]/g, '')
        .replace(/[→▶►]/g, ' to ')
        .replace(/[·•]/g, ', ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean);

const sentences = (text: string): string[] => text.split(/(?<=[.!?])\s+/).filter(Boolean);

/**
 * Tools often return one line of rows — "Outstanding invoices (11 total):
 * INV-0316: PKR 350,000; INV-0314: PKR 300,000; …" or "Arif Dental Clinic:
 * PKR 726,000 Dr; Digital Dental Solution: …". Reading all of it aloud is the
 * robot reciting a table, so speech keeps the first clause — the count, or the
 * name and its figure — and leaves the remaining rows to the panel.
 */
const firstClause = (line: string): string => {
  const parts = line.split(/\s*;\s*/).filter(Boolean);
  return parts.length >= 3 ? parts[0].replace(/[;:]+$/, '') : line;
};

const cutAtWord = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const at = cut.lastIndexOf(' ');
  return `${(at > 60 ? cut.slice(0, at) : cut).replace(/[,;:.\s]+$/, '')}…`;
};

/**
 * Field facts inside a dense read answer — "DS-0157: status in progress, received
 * …, delivery …, priority …" or a case-detail join "…; status: …; Received: …".
 * When an answer carries several facts, the first one is the short answer the
 * operator asked for; the rest is the field dump the panel already shows beside
 * the orb, so speech leaves it out.
 */
const DENSE_FACT = /\b(status|received|delivery|priority|material|shade|procedure|instructions|teeth|doctor|patient|case type)\b[^.;]{0,80}?(?=[,;.|\s]+(status|received|delivery|priority|material|shade|procedure|instructions|teeth|doctor|patient)\b|$)/gi;

const denseLead = (line: string): { answer: string; dump: string } => {
  const facts: Array<{ index: number; text: string }> = [];
  const re = new RegExp(DENSE_FACT.source, DENSE_FACT.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) facts.push({ index: m.index, text: m[0] });
  if (facts.length < 2) return { answer: line, dump: '' };
  const first = facts[0];
  const answer = line.slice(0, first.index + first.text.length).replace(/\s+/g, ' ').trim();
  const dump = line.slice(first.index + first.text.length).trim();
  return { answer, dump };
};

/**
 * What should actually be read aloud.
 *
 * A reply is written for the eye — a headline, then rows, then a note. Read
 * whole, that is a robot reciting a table. Speech therefore keeps the first
 * line (the answer) and at most two sentences of it, then points at the screen,
 * which already shows every row beside the orb.
 */
export const spokenSummary = (text: string): string => {
  const lines = speakableLines(text);
  if (!lines.length) return '';
  const [first, ...detail] = lines;
  const dense = denseLead(first);
  // If the line has multiple dense facts (status/received/delivery/priority),
  // speech leads with the first fact only; the panel already shows the rest.
  if (dense.dump) {
    const lead = dense.answer;
    const parts = sentences(lead);
    const spoken = cutAtWord(parts.slice(0, 2).join(' '), SPOKEN_LIMIT);
    const leftSomethingOut = lead !== first || parts.length > 2 || spoken !== lead;
    if (!leftSomethingOut) return spoken;
    return `${/[.!?…]$/.test(spoken) ? spoken : `${spoken.replace(/[,;:]+$/, '')}.`} ${DETAIL_POINTER}`;
  }
  const lead = firstClause(first);
  const parts = sentences(lead);
  const spoken = cutAtWord(parts.slice(0, 2).join(' '), SPOKEN_LIMIT);
  const leftSomethingOut = lead !== first || detail.length > 0 || parts.length > 2 || spoken !== lead;
  if (!leftSomethingOut) return spoken;
    // A clause cut at a semicolon, or a headline ending in a colon, has no full
  // stop; speech needs the pause before the pointer.
  return `${/[.!?…]$/.test(spoken) ? spoken : `${spoken.replace(/[,;:]+$/, '')}.`} ${DETAIL_POINTER}`;
};

/**
 * Pick a voice for the utterance: explicit URI wins, then a locale-prefix
 * match (en-PK preferred for Pakistani English, then en), then any English
 * voice, then nothing.
 */
export const pickVoice = (
  voices: SpeechSynthesisVoice[],
  preferredUri?: string,
  locale?: string,
): SpeechSynthesisVoice | null => {
  if (!voices.length) return null;
  if (preferredUri) {
    const hit = voices.find((v) => v.voiceURI === preferredUri);
    if (hit) return hit;
  }
  const want = (locale || 'en-PK').toLowerCase();
  const prefix = want.split('-')[0];
  const byLocale = voices.find((v) => (v.lang || '').toLowerCase().startsWith(want));
  if (byLocale) return byLocale;
  const byPrefix = voices.find((v) => (v.lang || '').toLowerCase().startsWith(prefix));
  if (byPrefix) return byPrefix;
  const anyEn = voices.find((v) => (v.lang || '').toLowerCase().startsWith('en'));
  return anyEn || null;
};

/**
 * Speak `text` aloud (after redaction). Returns false when speech is
 * unavailable or the caller should fall back to a visual-only confirmation.
 */
export const speak = (text: string, opts: SpeakOptions = {}): boolean => {
  if (!isSpeechSynthesisAvailable()) return false;
  const synth = window.speechSynthesis;
  const redacted = redactVoiceText(text || '', {
    allowClinicalDetail: opts.allowClinicalDetail,
    patientNames: opts.patientNames,
  }).text;
  const spoken = spokenSummary(redacted);
  if (!spoken) return false;

  try {
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(spoken);
    utterance.rate = clampRate(opts.rate);
    const voices = synth.getVoices();
    const chosen = pickVoice(voices, opts.voiceUri, opts.locale);
    if (chosen) utterance.voice = chosen;
    if (opts.onEnd) utterance.onend = () => opts.onEnd?.();
    if (opts.onError) utterance.onerror = (evt) => opts.onError?.(evt);
    synth.speak(utterance);
    return true;
  } catch (error) {
    opts.onError?.(error);
    return false;
  }
};

export const cancelSpeech = (): void => {
  if (!isSpeechSynthesisAvailable()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* never throw from a best-effort cancel */
  }
};

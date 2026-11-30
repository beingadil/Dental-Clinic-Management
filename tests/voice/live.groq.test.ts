/**
 * @vitest-environment jsdom
 *
 * Live Groq smoke suite — runs ONLY when GROQ_API_KEY is set in the
 * environment. Otherwise every test skips and no network call is made.
 *
 * The app never reads GROQ_API_KEY, and it never stores a key in the page: the
 * key is owned by the Rust backend (`src-tauri/src/jarvis_ai.rs`) and the model
 * request is a Tauri command. A test process cannot seed that store from an
 * environment variable, so this suite only runs when BOTH GROQ_API_KEY and
 * JARVIS_DESKTOP_LIVE are set, inside a desktop dev build where Settings →
 * Jarvis AI already holds the key. Otherwise everything skips, offline.
 *
 * Run with: JARVIS_DESKTOP_LIVE=1 GROQ_API_KEY=... npx vitest run tests/voice/live.groq.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { askAssistant } from '../../src/services/voiceAssistant';

const hasKey = !!process.env.GROQ_API_KEY && !!process.env.JARVIS_DESKTOP_LIVE;
const TIMEOUT = 15_000;

/** Fake ctx, identical in shape to tests/services/voiceFallback.test.ts. */
const ctx = {
  labs: [
    { id: 'l1', name: 'Mir Dental' },
    { id: 'l2', name: 'Iqbal Dental' },
  ],
  invoices: [],
  cases: [],
  advancePayments: [],
  accountAdjustments: [],
  user: null,
  api: {
    labs: [
      { id: 'l1', name: 'Mir Dental' },
      { id: 'l2', name: 'Iqbal Dental' },
    ],
    invoices: [],
    cases: [],
    advancePayments: [],
    setCurrentView: () => {},
    addLab: () => ({ id: 'x', name: '' } as never),
    updateLab: () => {},
    updateCase: () => {},
    addCaseNote: () => {},
    recordQcCase: () => ({} as never),
    archiveCase: () => {},
    recordTransactionV2: () => ({ receiptNumber: 'REC' } as never),
    recordAdvanceDepositV2: () => ({ receiptNumber: 'REC' } as never),
  },
} as never;

describe.skipIf(!hasKey)('live groq', () => {
  // The key must already be saved in the app (Settings → Jarvis AI); nothing
  // here writes credentials into the page.
  beforeAll(() => { /* nothing to seed — the backend owns the key */ });
  afterAll(() => { /* nothing to restore */ });

  it('answers "Mir Dental balance" with real text', async () => {
    const result = await askAssistant('Mir Dental balance', ctx);
    console.log('[live groq] "Mir Dental balance" ->', JSON.stringify(result.text));
    expect(result.text).toBeTruthy();
    expect(result.text.length).toBeGreaterThan(10);
  }, TIMEOUT);

  it('answers "show the books" (clarification or ledger)', async () => {
    const result = await askAssistant('show the books', ctx);
    console.log('[live groq] "show the books" ->', JSON.stringify(result.text));
    expect(result.text).toBeTruthy();
    expect(result.text.length).toBeGreaterThan(10);
  }, TIMEOUT);

  it('answers "cash collected today"', async () => {
    const result = await askAssistant('cash collected today', ctx);
    console.log('[live groq] "cash collected today" ->', JSON.stringify(result.text));
    expect(result.text).toBeTruthy();
    expect(result.text.length).toBeGreaterThan(10);
  }, TIMEOUT);

  it('handles the free-form "mir" with a clarification', async () => {
    const result = await askAssistant('mir', ctx);
    console.log('[live groq] "mir" ->', JSON.stringify(result.text));
    expect(result.text).toBeTruthy();
    expect(result.text.length).toBeGreaterThan(10);
    // Soft clarification check: expect a "which clinic"-style question or suggestions.
    expect(result.text).toMatch(/which clinic|what would you like|suggest|mir/i);
  }, TIMEOUT);
});

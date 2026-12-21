/**
 * Tool-result folding (audit J-12).
 *
 * One model turn can call several tools. The loop used to return the first
 * "direct" result immediately, so a read that came first silently dropped the
 * write/navigate after it, and a navigate after a write dropped the write.
 * The fold collects every result of the turn before deciding what to return:
 * writes win, navigation rides along, reads become notes.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/services/voiceAiRouter', () => ({ aiChatTools: vi.fn() }));

import { aiChatTools } from '../../src/services/voiceAiRouter';
import { foldToolResults, runAgenticLoop } from '../../src/services/voiceAgent';

const read = (text: string) => ({ text, direct: true as const, toolId: 'case_detail' });
const write = (summary: string) => ({
  text: summary,
  direct: true as const,
  toolId: 'setCaseStatus',
  risk: 'write' as const,
  pendingWrite: {
    kind: 'setCaseStatus' as const, amount: 0, clinicHint: 'DS-0001',
    caseNumber: 'DS-0001', targetStatus: 'ready', method: 'bank' as const,
  },
});
const nav = (view: string) => ({ text: `Opening ${view}.`, direct: true as const, toolId: 'navigate', navigateTo: view });

describe('foldToolResults', () => {
  it('keeps the write that follows a read', () => {
    const folded = foldToolResults([read('Here is DS-0001.'), write('Move DS-0001 to ready')]);
    expect(folded.actions.map((a) => a.summary)).toEqual(['Move DS-0001 to ready']);
    expect(folded.notes).toEqual(['Here is DS-0001.']);
  });

  it('keeps the navigate that follows a write', () => {
    const folded = foldToolResults([write('Move DS-0001 to ready'), nav('cases')]);
    expect(folded.actions).toHaveLength(1);
    expect(folded.navigateTo).toBe('cases');
  });

  it('keeps both when the navigate comes first', () => {
    const folded = foldToolResults([nav('cases'), write('Move DS-0001 to ready')]);
    expect(folded.actions).toHaveLength(1);
    expect(folded.navigateTo).toBe('cases');
  });

  it('joins two reads instead of returning only the first', () => {
    const folded = foldToolResults([read('First.'), read('Second.')]);
    expect(folded.notes).toEqual(['First.', 'Second.']);
    expect(folded.actions).toEqual([]);
  });

  it('keeps the choices a read offered', () => {
    const folded = foldToolResults([{ text: 'Which clinic?', direct: true, choices: ['Mir Dental', 'City Smiles'] }]);
    expect(folded.choices).toEqual(['Mir Dental', 'City Smiles']);
  });
});

const ctx = {
  cases: [{
    id: 'c1', case_number: 'DS-0001', patient_name: 'Mateen Ali', case_type_name: 'Zirconia Crown',
    status: 'qc', priority: 'normal', lab_id: 'l1', selected_teeth: [26], history: [],
  }],
  labs: [], invoices: [], advancePayments: [], accountAdjustments: [],
  caseTypes: [], labContacts: [], labAddresses: [], pricingOverrides: [],
  qcInspections: [], caseNotes: {}, caseAttachments: {}, templates: [],
  doctorPreferences: [], allPayments: [], reconciliationItems: [], auditEvents: [], user: null,
} as any;

const domainCall = {
  id: 'd1',
  function: { name: 'select_domain', arguments: JSON.stringify({ domains: ['cases'] }) },
};

const reply = (toolCalls: unknown[]) => ({
  content: null, tool_calls: toolCalls, provider: 'groq', providerName: 'Groq', error: null,
});

describe('runAgenticLoop keeps every call of a multi-call turn', () => {
  it('does not drop a write that comes after a read', async () => {
    vi.mocked(aiChatTools).mockReset();
    vi.mocked(aiChatTools)
      .mockResolvedValueOnce(reply([domainCall]) as any)
      .mockResolvedValueOnce(reply([
        { id: 't1', function: { name: 'help', arguments: '{}' } },
        { id: 't2', function: { name: 'setCaseStatus', arguments: JSON.stringify({ caseNumber: 'DS-0001', targetStatus: 'ready' }) } },
      ]) as any);

    const result = await runAgenticLoop('move DS-0001 to ready and count the cases', ctx, null);

    expect(result?.pendingWrite?.kind).toBe('setCaseStatus');
    expect(result?.text).toContain('DS-0001');
  });

  it('does not drop a write when a navigate follows it', async () => {
    vi.mocked(aiChatTools).mockReset();
    vi.mocked(aiChatTools)
      .mockResolvedValueOnce(reply([domainCall]) as any)
      .mockResolvedValueOnce(reply([
        { id: 't1', function: { name: 'setCaseStatus', arguments: JSON.stringify({ caseNumber: 'DS-0001', targetStatus: 'ready' }) } },
        { id: 't2', function: { name: 'navigate', arguments: JSON.stringify({ view: 'cases' }) } },
      ]) as any);

    const result = await runAgenticLoop('move DS-0001 to ready and open cases', ctx, null);

    expect(result?.pendingWrite?.kind).toBe('setCaseStatus');
    expect(result?.navigateTo).toBe('cases');
  });
});

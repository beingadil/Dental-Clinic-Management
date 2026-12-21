/**
 * Domain routing must fail open, not closed (audit J-19).
 *
 * Before the planner runs, a small model call picks which app areas the
 * sentence needs and only those tool schemas are sent. When that call failed
 * (rate limit, network, malformed reply) the router returned an empty list, so
 * the turn silently ran with the core tools only and a needed
 * payment/case/print tool was simply absent. A failure now sends the full
 * tool list instead.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/services/voiceAiRouter', () => ({ aiChatTools: vi.fn() }));

import { aiChatTools } from '../../src/services/voiceAiRouter';
import { runAgenticLoop } from '../../src/services/voiceAgent';

const ctx = {
  labs: [], invoices: [], advancePayments: [], accountAdjustments: [], cases: [],
  caseTypes: [], labContacts: [], labAddresses: [], pricingOverrides: [],
  qcInspections: [], caseNotes: {}, caseAttachments: {}, templates: [],
  doctorPreferences: [], allPayments: [], reconciliationItems: [], auditEvents: [], user: null,
} as any;

const done = { content: 'Done.', tool_calls: null, provider: 'groq', providerName: 'Groq', error: null };

const toolNamesOfSecondCall = (): string[] =>
  vi.mocked(aiChatTools).mock.calls[1][1].map((t) => t.function.name);

describe('a failed domain-router call keeps the tools', () => {
  it('sends every tool when the router throws', async () => {
    vi.mocked(aiChatTools).mockReset();
    vi.mocked(aiChatTools)
      .mockRejectedValueOnce(new Error('router offline'))
      .mockResolvedValueOnce(done as any);

    await runAgenticLoop('record a payment for Mir Dental', ctx, null);

    const sent = toolNamesOfSecondCall();
    expect(sent).toContain('recordPayment');
    expect(sent).toContain('create_case_type');
  });

  it('sends every tool when the router reports a provider error', async () => {
    vi.mocked(aiChatTools).mockReset();
    vi.mocked(aiChatTools)
      .mockResolvedValueOnce({ content: null, tool_calls: null, provider: 'groq', providerName: 'Groq', error: 'rate_limited' } as any)
      .mockResolvedValueOnce(done as any);

    await runAgenticLoop('print the invoice for DS-0001', ctx, null);

    const sent = toolNamesOfSecondCall();
    expect(sent).toContain('printSettingsSave');
    expect(sent).toContain('deleteCase');
  });

  it('still narrows to the chosen areas when the router answers', async () => {
    vi.mocked(aiChatTools).mockReset();
    vi.mocked(aiChatTools)
      .mockResolvedValueOnce({
        content: null,
        tool_calls: [{ id: 'd1', function: { name: 'select_domain', arguments: JSON.stringify({ domains: ['billing'] }) } }],
        provider: 'groq', providerName: 'Groq', error: null,
      } as any)
      .mockResolvedValueOnce(done as any);

    await runAgenticLoop('how much did we collect today', ctx, null);

    const sent = toolNamesOfSecondCall();
    expect(sent).toContain('recordPayment');
    // A cases-only tool is not sent for a billing turn.
    expect(sent).not.toContain('deleteCase');
  });
});

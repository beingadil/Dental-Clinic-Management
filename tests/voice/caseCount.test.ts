/**
 * `case_count` regression: the tool referenced an undeclared `status` variable,
 * so any call (with or without a status filter) threw a ReferenceError instead
 * of answering. The tool must always return a read result.
 */
import { describe, it, expect } from 'vitest';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';

const ctx = {
  labs: [{ id: 'l1', name: 'Mir Dental' }],
  invoices: [],
  advancePayments: [],
  accountAdjustments: [],
  cases: [
    { id: 'c1', case_number: 'DS-0001', lab_id: 'l1', status: 'ready', archived_at: null },
    { id: 'c2', case_number: 'DS-0002', lab_id: 'l1', status: 'delivered', archived_at: null },
    { id: 'c3', case_number: 'DS-0003', lab_id: 'l1', status: 'ready', archived_at: null },
  ],
  user: null,
};

const runCaseCount = async (args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === 'case_count');
  expect(tool, 'case_count is registered').toBeTruthy();
  return tool!.run(ctx as never, args);
};

describe('case_count tool', () => {
  it('counts every case when no filter is supplied (does not throw)', async () => {
    const result = await runCaseCount({});
    expect(result).toMatchObject({ kind: 'read' });
    expect((result as { text: string }).text).toContain('3');
  });

  it('applies a status filter without throwing', async () => {
    const result = await runCaseCount({ status: 'ready' });
    expect(result).toMatchObject({ kind: 'read' });
    const text = (result as { text: string }).text;
    expect(text).toContain('2');
    expect(text).toContain('ready');
  });

  it('resolves a clinic name and combines it with a status', async () => {
    const result = await runCaseCount({ clinic: 'Mir Dental', status: 'delivered' });
    expect(result).toMatchObject({ kind: 'read' });
    const text = (result as { text: string }).text;
    expect(text).toContain('1');
    expect(text).toContain('Mir Dental');
  });

  it('reports an unknown clinic instead of throwing', async () => {
    const result = await runCaseCount({ clinic: 'Nowhere Dental' });
    expect(result).toMatchObject({ kind: 'read' });
    expect((result as { text: string }).text).toMatch(/could not find a clinic/i);
  });
});

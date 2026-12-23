/**
 * LLM-supplied case status/priority must be validated before a pending write
 * is queued. The values land in CHECK-constrained columns; one bad value aborts
 * the whole sync transaction and every unsaved change is lost on reload.
 */
import { describe, it, expect } from 'vitest';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';

const ctx: any = {
  labs: [],
  invoices: [],
  advancePayments: [],
  accountAdjustments: [],
  cases: [
    { id: 'c1', case_number: 'DS-0001', status: 'received', priority: 'normal', archived_at: null },
    { id: 'c2', case_number: 'DS-0002', status: 'ready', priority: 'normal', archived_at: null },
  ],
  user: null,
};

const run = async (id: string, args: Record<string, unknown>): Promise<any> => {
  const tool = VOICE_TOOLS.find((t) => t.id === id)!;
  expect(tool, `tool ${id} must exist`).toBeTruthy();
  return tool.run(ctx, args);
};

describe('case status validation', () => {
  it('refuses an unknown status instead of queueing a sync-breaking write', async () => {
    const r = await run('setCaseStatus', { caseNumber: 'DS-0001', targetStatus: 'complete' });
    expect(r.kind).toBe('read');
    expect(r.pending).toBeUndefined();
    expect(r.text).toMatch(/draft|received|in_progress|qc|ready|delivered|revision|cancelled/);
  });

  it('still queues a valid status', async () => {
    const r = await run('setCaseStatus', { caseNumber: 'DS-0001', targetStatus: 'ready' });
    expect(r.kind).toBe('action');
    expect(r.pending.targetStatus).toBe('ready');
  });

  it('refuses an unknown bulk status', async () => {
    const r = await run('bulkCaseStatus', { caseNumbers: ['DS-0001', 'DS-0002'], targetStatus: 'complete' });
    expect(r.kind).toBe('read');
    expect(r.pending).toBeUndefined();
  });
});

describe('case priority validation', () => {
  it('refuses an unknown priority', async () => {
    const r = await run('casePriority', { caseNumber: 'DS-0001', priority: 'medium' });
    expect(r.kind).toBe('read');
    expect(r.pending).toBeUndefined();
    expect(r.text).toMatch(/low|normal|high|urgent/);
  });

  it('still queues a valid priority', async () => {
    const r = await run('casePriority', { caseNumber: 'DS-0001', priority: 'high' });
    expect(r.kind).toBe('action');
    expect(r.pending.priority).toBe('high');
  });

  it('refuses an unknown priority inside a multi-field update', async () => {
    const r = await run('caseUpdateFields', { caseNumber: 'DS-0001', priority: 'medium', shade: 'A2' });
    expect(r.kind).toBe('read');
    expect(r.pending).toBeUndefined();
  });
});

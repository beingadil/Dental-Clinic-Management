import { describe, it, expect } from 'vitest';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';
import { newTraceId } from '../../src/services/voiceSession';

const run = async (id: string, ctx: unknown, args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} is registered`).toBeTruthy();
  return tool!.run(ctx as never, args);
};

describe('ask_user — asking instead of guessing', () => {
  it('returns the question with the options the operator can pick', async () => {
    const res = await run('ask_user', {}, { question: 'Which clinic?', options: ['Mir Dental', 'Iqbal Dental'] });
    expect(res).toMatchObject({ kind: 'read', text: 'Which clinic?' });
    expect((res as { choices?: string[] }).choices).toEqual(['Mir Dental', 'Iqbal Dental']);
  });

  it('drops duplicates, blanks and the surplus beyond four options', async () => {
    const res = await run('ask_user', {}, {
      question: 'Which one?',
      options: ['A', 'A', '  ', 'B', 'C', 'D', 'E'],
    });
    expect((res as { choices?: string[] }).choices).toEqual(['A', 'B', 'C', 'D']);
  });

  it('a single option is not a choice — it stays a plain question', async () => {
    const res = await run('ask_user', {}, { question: 'Which clinic?', options: ['Mir Dental'] });
    expect((res as { choices?: string[] }).choices).toBeUndefined();
  });
});

describe('what_changed — the digest phase 2 asks for', () => {
  const event = (minutesAgo: number, action: string, ref?: string) => ({
    timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    action,
    entity_ref: ref,
  });

  it('counts what happened inside the window and names the newest', async () => {
    const ctx = { auditEvents: [event(30, 'PAYMENT_RECORDED', 'INV-0007'), event(60, 'CASE_STATUS_CHANGED', 'DS-0157')] };
    const res = await run('what_changed', ctx, { hours: 24 });
    expect((res as { text: string }).text).toContain('2 change(s)');
    expect((res as { text: string }).text).toContain('INV-0007');
  });

  it('says so plainly when nothing was recorded', async () => {
    const ctx = { auditEvents: [event(60 * 30, 'PAYMENT_RECORDED', 'INV-0007')] };
    const res = await run('what_changed', ctx, { hours: 24 });
    expect((res as { text: string }).text).toMatch(/Nothing was recorded/);
  });
});

describe('fill_form — dictation that never commits', () => {
  it('refuses politely when the named form is not open', async () => {
    const res = await run('fill_form', {}, { target: 'payment', data: { amount: 5000 } });
    expect((res as { text: string }).text).toMatch(/not open/);
  });

  it('asks which form when no target is given', async () => {
    const res = await run('fill_form', {}, { data: { amount: 5000 } });
    expect((res as { text: string }).text).toMatch(/Which form|No form is open/);
  });
});

describe('trace ids', () => {
  it('gives every request its own id', () => {
    const a = newTraceId();
    const b = newTraceId();
    expect(a).toBeTruthy();
    expect(a).not.toBe(b);
  });
});

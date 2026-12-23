/**
 * Multiple writes in one turn (audit J-13).
 *
 * `actionResult` used to return only the first destructive action and drop
 * every other action the model asked for: "delete DS-0001 and DS-0002"
 * proposed one delete, and a write queued behind a destructive one vanished.
 * Now every action is kept: the first on the card, the rest in an ordered
 * queue the shell drains after each gate resolves.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { actionResult, type AgentAction } from '../../src/services/voiceAgent';

const action = (n: number, risk: 'write' | 'destructive'): AgentAction => ({
  summary: `Action ${n}`,
  risk,
  toolId: risk === 'destructive' ? 'deleteCase' : 'setCaseStatus',
  pending: {
    kind: risk === 'destructive' ? 'deleteCase' : 'setCaseStatus',
    amount: 0,
    clinicHint: `DS-000${n}`,
    caseNumber: `DS-000${n}`,
    method: 'bank',
  } as AgentAction['pending'],
});

describe('actionResult keeps every action', () => {
  it('queues every destructive action instead of discarding all but the first', () => {
    const result = actionResult([action(1, 'destructive'), action(2, 'destructive')], []);
    expect(result.pendingWrite?.caseNumber).toBe('DS-0001');
    expect(result.pendingQueue?.map((q) => q.pending.caseNumber)).toEqual(['DS-0001', 'DS-0002']);
    expect(result.text).toContain('Action 1');
    expect(result.text).toContain('Action 2');
  });

  it('keeps an ordinary write queued behind a destructive one', () => {
    const result = actionResult([action(1, 'write'), action(2, 'destructive')], []);
    // The destructive gate goes first, the write still follows it.
    expect(result.pendingWrite?.caseNumber).toBe('DS-0002');
    expect(result.pendingQueue).toHaveLength(2);
    expect(result.pendingQueue?.[1].pending.caseNumber).toBe('DS-0001');
    expect(result.text).toContain('Action 1');
    expect(result.text).toContain('Action 2');
  });
});

describe('the shell drains a queued plan', () => {
  const shell = readFileSync(
    fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
    'utf8',
  );

  it('keeps the remaining actions in a ref and arms them after a gate', () => {
    expect(shell).toContain('pendingQueueRef');
    expect(/const drainQueue[\s\S]{0,500}?queueWriteRef\.current/.test(shell)).toBe(true);
    // Every resolved gate (applied write) continues with the next action.
    const confirmed = [...shell.matchAll(/await executeWrite\(cmd\);/g)].map((m) => m.index ?? -1);
    expect(confirmed.length).toBeGreaterThanOrEqual(1);
    for (const at of confirmed) {
      expect(shell.slice(at, at + 600)).toMatch(/drainQueue\(\)/);
    }
  });

  it('does not re-arm the action already on the card', () => {
    // pendingQueue contains the whole turn; the first entry is pendingWrite.
    expect(/pendingQueue[\s\S]{0,120}?\.slice\(1\)/.test(shell)).toBe(true);
  });
});

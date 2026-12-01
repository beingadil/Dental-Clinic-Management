import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordTurn, noteEntities, currentEntities, sessionPrompt, resetSession,
} from '../../src/services/voiceSession';

beforeEach(() => resetSession());

describe('voice session memory', () => {
  it('is empty until something is said', () => {
    expect(sessionPrompt()).toBe('');
    expect(currentEntities()).toEqual({});
  });

  it('hands the last exchanges to the planner as follow-up context', () => {
    recordTurn('Mir Dental balance', 'Mir Dental: PKR 42,000 Dr.');
    recordTurn('and last month?', 'Last month: PKR 12,000 collected.');
    const prompt = sessionPrompt();
    expect(prompt).toContain('Mir Dental balance');
    expect(prompt).toContain('and last month?');
    expect(prompt).toMatch(/follow-up/i);
  });

  it('keeps the references a short follow-up points at', () => {
    noteEntities({ clinic: 'Mir Dental', caseNumber: 'DS-0393' });
    expect(currentEntities()).toEqual({ clinic: 'Mir Dental', caseNumber: 'DS-0393' });
    const prompt = sessionPrompt();
    expect(prompt).toContain('clinic "Mir Dental"');
    expect(prompt).toContain('case DS-0393');
  });

  it('ignores blank references and trims very long answers', () => {
    noteEntities({ clinic: '   ' });
    expect(currentEntities().clinic).toBeUndefined();
    recordTurn('q', 'x'.repeat(400));
    expect(sessionPrompt()).toContain('…');
    expect(sessionPrompt()).not.toContain('x'.repeat(250));
  });

  it('forgets everything on reset', () => {
    recordTurn('a', 'b');
    noteEntities({ clinic: 'Mir Dental' });
    resetSession();
    expect(sessionPrompt()).toBe('');
  });
});

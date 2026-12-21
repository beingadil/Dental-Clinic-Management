// @vitest-environment jsdom
/**
 * Voice state belongs to one signed-in operator (audit J-09).
 *
 * The conversation memory (voiceSession) and the remembered exchanges
 * (voiceMemory) are module-level, so they outlived a sign-out: the next person
 * on the machine saw the previous operator's last exchanges in the planner
 * prompt and their memory cards in the Studio. They are emptied with the rest
 * of the operator's pending state whenever the signed-in user changes.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { clearOperatorMemory } from '../../src/services/jarvisOperatorMemory';
import {
  currentEntities, noteEntities, recordTurn, resetSession, sessionPrompt,
} from '../../src/services/voiceSession';
import { clearMemories, listMemories, remember } from '../../src/services/voiceMemory';

beforeEach(() => {
  localStorage.clear();
  resetSession();
  clearMemories();
});

describe('a user switch forgets the previous operator', () => {
  it('clears the conversation and the remembered exchanges', () => {
    recordTurn('Mir Dental balance', 'PKR 42,000 Dr');
    noteEntities({ clinic: 'Mir Dental', caseNumber: 'DS-0001' });
    remember('Mir Dental balance', 'PKR 42,000 Dr');

    expect(sessionPrompt()).not.toBe('');
    expect(listMemories()).toHaveLength(1);

    clearOperatorMemory();

    expect(sessionPrompt()).toBe('');
    expect(currentEntities()).toEqual({});
    expect(listMemories()).toEqual([]);
  });

  it('leaves nothing behind when called twice', () => {
    remember('a', 'b');
    clearOperatorMemory();
    clearOperatorMemory();
    expect(listMemories()).toEqual([]);
  });
});

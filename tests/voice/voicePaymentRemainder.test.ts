/**
 * J-04 / ML-04 / BILL-14 — a voice payment must never drop its remainder.
 *
 * The shell used to post every payment with `saveRemainingAsAdvance: false`
 * and then tell the operator the excess was "held on the receipt". The
 * journal credits CUSTOMER_ADVANCES for that excess, so without an advance
 * document the money existed only as a liability: it could not be spent,
 * refunded or reconciled. The shell must keep the remainder in the wallet
 * (announced at the amber gate, where the operator can still cancel) and say
 * where it went.
 *
 * Read as text, like the other voice tests: VoiceShell is a component over a
 * large context surface and this contract is textual.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const shell = readFileSync(
  fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
  'utf8',
);

describe('voice payment remainder', () => {
  it('never posts a payment with the remainder explicitly dropped', () => {
    expect(shell).not.toContain('saveRemainingAsAdvance: false');
  });

  it('keeps the remainder as advance exactly when one exists', () => {
    expect(/saveRemainingAsAdvance:\s*unapplied > 0/.test(shell)).toBe(true);
  });

  it('announces the advance at the gate and in the receipt instead of claiming it is held', () => {
    expect(shell).toContain('kept as clinic advance credit');
    expect(shell).not.toContain('held on the receipt');
  });
});

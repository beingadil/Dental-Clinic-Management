import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildAuditEvent } from '../../src/services/transactionDomain';

/**
 * ML-11: audit ids came from `aud-${Date.now()}`. Two events built in one
 * synchronous handler (a verified bank payment's PAYMENT_COLLECTED and its
 * RECONCILIATION_VERIFIED, or a two-field voucher correction) share a
 * millisecond and therefore an id; `syncCore` dedupes `audit_events` by id, so
 * one audit line never reaches SQLite.
 */

const event = (action: string) => ({
  actor: 'Manager',
  action,
  entity_type: 'payment',
  entity_id: 'pay-1',
  entity_ref: 'PAY-0001',
});

describe('buildAuditEvent mints one id per event (ML-11)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds distinct ids for two events in one synchronous handler', () => {
    // The collision is a same-millisecond one: pin the clock so the test is
    // deterministic instead of depending on how fast the two calls run.
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    const a = buildAuditEvent(event('PAYMENT_COLLECTED'));
    const b = buildAuditEvent(event('RECONCILIATION_VERIFIED'));
    expect(a.id).not.toBe(b.id);
  });

  it('keeps ids unique across a burst built in the same millisecond', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    const ids = Array.from({ length: 500 }, (_, i) => buildAuditEvent(event(`EVENT_${i}`)).id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps an explicit identity id and timestamp when a caller supplies one', () => {
    const e = buildAuditEvent(event('PAYMENT_DELETED'), { id: 'aud-fixed', at: '2026-10-05 10:00' });
    expect(e.id).toBe('aud-fixed');
    expect(e.timestamp).toBe('2026-10-05 10:00');
  });
});

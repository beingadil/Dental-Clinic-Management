import { describe, it, expect } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { auditRepo } from '../../src/db/repos';
import { businessTimestamp, getDateStr, normalizeTimestamp } from '../../src/utils/dateUtils';

/**
 * DATA-14: the same timestamp columns hold two encodings - the local business
 * stamp `YYYY-MM-DD HH:mm` (written by the app) and an ISO `...T...Z` string
 * (written by the repo/sync defaults). In one column the ISO form sorts before
 * every local stamp of the same day (space < T) and a day filter reads the ISO
 * date as a UTC day. One parser must read them all on the operator's clock.
 */

/** The instant a stored value denotes, computed independently of dateUtils. */
function instantOf(value: string): number {
  if (/[TZ]/.test(value)) return Date.parse(value);
  const [day, time = '00:00'] = value.split(' ');
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm).getTime();
}

describe('one parsed clock for mixed timestamp encodings', () => {
  it('orders a mixed-encoding column chronologically', () => {
    const rows = [
      { id: 'iso-morning', ts: '2026-12-07T02:00:00.000Z' },
      { id: 'local-midday', ts: '2026-12-07 11:00' },
      { id: 'iso-evening', ts: '2026-12-07T18:00:00.000Z' },
      { id: 'local-early', ts: '2026-12-07 08:00' },
      { id: 'iso-prevday', ts: '2026-12-06T22:30:00.000Z' },
    ];
    const expected = [...rows].sort((a, b) => instantOf(a.ts) - instantOf(b.ts)).map((r) => r.id);
    const actual = [...rows]
      .sort((a, b) => businessTimestamp(a.ts) - businessTimestamp(b.ts))
      .map((r) => r.id);
    expect(actual).toEqual(expected);
  });

  it('normalizes every stored shape to the local business stamp', () => {
    expect(normalizeTimestamp('2026-12-07 08:00')).toBe('2026-12-07 08:00');
    expect(normalizeTimestamp('2026-12-07T02:00:00.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    // The normalized value names the same local day as the instant it denotes.
    const instant = Date.parse('2026-12-07T23:30:00.000Z');
    expect(normalizeTimestamp('2026-12-07T23:30:00.000Z').slice(0, 10)).toBe(getDateStr(new Date(instant)));
  });

  it('new audit rows are written in the local business format', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);
    const row = auditRepo.log({ action: 'case.created', entity_type: 'case', entity_id: 'case-1' });
    expect(row.timestamp).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('the migration makes a mixed-encoding audit column order and day-filter by one clock', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    // A database at the last schema before the timestamp normalization.
    eng.migrate(MIGRATIONS.filter((m) => m.name !== 'audit_events_append_only' && m.name !== 'normalize_business_timestamps'));
    setDatabase(eng);

    const mixed = [
      { id: 'iso-morning', ts: '2026-12-07T02:00:00.000Z' },
      { id: 'local-midday', ts: '2026-12-07 11:00' },
      { id: 'iso-evening', ts: '2026-12-07T18:00:00.000Z' },
      { id: 'local-early', ts: '2026-12-07 08:00' },
      { id: 'iso-prevday', ts: '2026-12-06T22:30:00.000Z' },
    ];
    for (const r of mixed) {
      eng.run(
        `INSERT INTO audit_events (id, timestamp, actor, action, entity_type, entity_id)
         VALUES (?, ?, 'System', 'case.created', 'case', 'case-1')`,
        [r.id, r.ts],
      );
    }

    eng.migrate();

    const rows = eng.all<{ id: string; timestamp: string }>('SELECT id, timestamp FROM audit_events');
    for (const r of rows) expect(r.timestamp, r.id).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const expectedDesc = [...mixed].sort((a, b) => instantOf(b.ts) - instantOf(a.ts)).map((r) => r.id);
    const desc = eng
      .all<{ id: string }>('SELECT id FROM audit_events ORDER BY timestamp DESC')
      .map((r) => r.id);
    expect(desc).toEqual(expectedDesc);

    // A local-day filter must return exactly the rows whose INSTANT falls on
    // that local day - not the rows whose UTC date part happens to match.
    const probe = mixed.find((r) => r.id === 'iso-prevday')!;
    const day = getDateStr(new Date(instantOf(probe.ts)));
    const filtered = eng
      .all<{ id: string }>('SELECT id FROM audit_events WHERE timestamp LIKE ? ORDER BY timestamp DESC', [`${day}%`])
      .map((r) => r.id);
    const expectedFiltered = expectedDesc.filter(
      (id) => getDateStr(new Date(instantOf(mixed.find((r) => r.id === id)!.ts))) === day,
    );
    expect(filtered).toEqual(expectedFiltered);
  });
});

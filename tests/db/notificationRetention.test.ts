import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  NOTIFICATION_CAP,
  syncCollectionsToDb,
  type SyncCollections,
} from '../../src/db/syncCore';

/**
 * O6 retention: the sync keeps the newest 500 read/archived notifications and
 * never drops unread ones. The prune must run AFTER the incremental apply, or
 * the rows this sync inserted come straight back.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

afterEach(() => {
  vi.useRealTimers();
  setDatabase(null);
});

function collections(overrides: Partial<Record<keyof SyncCollections, any>> = {}): SyncCollections {
  return {
    labs: [], caseTypes: [], cases: [], invoices: [], advancePayments: [],
    accountAdjustments: [], journalEntries: [], reconciliationItems: [],
    notifications: [], savedVouchers: [], auditEvents: [], templates: [],
    labContacts: [], labAddresses: [], pricingOverrides: [], labReviews: [],
    doctorPreferences: [], caseNotes: {}, caseAttachments: {}, qcInspections: [],
    ...overrides,
  } as SyncCollections;
}

function flush(data: SyncCollections): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(data);
    vi.advanceTimersByTime(150);
  } finally {
    vi.useRealTimers();
  }
}

const notif = (i: number, read: boolean) => ({
  id: `n-${String(i).padStart(4, '0')}`,
  type: 'system',
  title: `Alert ${i}`,
  message: 'test',
  read,
  is_read: read,
  is_archived: false,
  created_at: `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
});

describe('notification retention', () => {
  it('keeps the newest capped read notifications and every unread one', () => {
    const notifications = [
      ...Array.from({ length: NOTIFICATION_CAP + 25 }, (_, i) => notif(i, true)),
      notif(9001, false),
      notif(9002, false),
    ];
    flush(collections({ notifications }));

    const rows = engine.all<{ id: string; read: number }>(
      'SELECT id, read FROM notifications ORDER BY id',
    );
    expect(rows.filter((r) => r.read === 1)).toHaveLength(NOTIFICATION_CAP);
    expect(rows.filter((r) => r.read === 0).map((r) => r.id)).toEqual(['n-9001', 'n-9002']);
    // The oldest read rows went first; the newest read row stayed.
    expect(rows.some((r) => r.id === 'n-0000')).toBe(false);
    expect(rows.some((r) => r.id === `n-${String(NOTIFICATION_CAP + 24).padStart(4, '0')}`)).toBe(true);
  });

  it('stays capped when the same mirror is synced again', () => {
    const notifications = Array.from({ length: NOTIFICATION_CAP + 10 }, (_, i) => notif(i, true));
    flush(collections({ notifications }));
    flush(collections({ notifications: notifications.slice() }));
    expect(engine.rowCount('notifications')).toBe(NOTIFICATION_CAP);
  });
});

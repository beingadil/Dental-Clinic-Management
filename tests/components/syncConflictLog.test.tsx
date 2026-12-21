// @vitest-environment jsdom
/**
 * Conflict Log: what the sync archive stores, shown side by side, with the one
 * action it offers - restoring the losing version.
 *
 * The archive is reached through the repository accessor and the restore
 * through syncService, so both are stubbed at those boundaries: the test pins
 * that the rendered values come from the archived JSON and that clicking
 * restore calls the real service with the archive row's id (the service is
 * what writes it back through the normal logged path).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => {
  const engine = { name: 'fake-engine' };
  const entries = [
    {
      id: 7,
      table_name: 'labs',
      row_id: '["lab-1"]',
      loser_json: JSON.stringify({ id: 'lab-1', name: 'Old Name', opening_balance: 100 }),
      winner_json: JSON.stringify({ id: 'lab-1', name: 'New Name', opening_balance: 100 }),
      origin_device: 'device-from-the-other-laptop',
      at: '2026-12-17T10:30:00.000Z',
    },
  ];
  return {
    engine,
    entries,
    all: vi.fn(() => entries),
    restore: vi.fn(() => ({ table: 'labs', rowId: '["lab-1"]', outcome: 'updated' })),
  };
});

vi.mock('../../src/db', () => ({ getDatabase: () => h.engine }));
vi.mock('../../src/db/repos', () => ({
  syncArchiveRepo: {
    all: h.all,
    count: () => h.entries.length,
  },
}));
vi.mock('../../src/services/syncService', () => ({
  restoreSyncArchiveEntry: h.restore,
}));

import { SyncConflictLog } from '../../src/components/settings/SyncConflictLog';

beforeEach(() => {
  h.all.mockClear();
  h.restore.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('the Conflict Log', () => {
  it('lists archived conflicts and restores a version as a normal change', () => {
    render(<SyncConflictLog />);

    // The summary line carries what the log is for: table, row, when, who.
    expect(screen.getByText('Conflict Log')).toBeTruthy();
    expect(screen.getByText('labs')).toBeTruthy();
    expect(screen.getByText('["lab-1"]')).toBeTruthy();
    expect(screen.getByTitle(h.entries[0].at)).toBeTruthy();
    expect(screen.getByText('from device-f')).toBeTruthy();

    // Both versions are hidden until the entry is opened.
    expect(screen.queryByText('Old Name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));

    // Losing vs winning values, side by side, with the differing field shown.
    expect(screen.getByText('Old Name')).toBeTruthy();
    expect(screen.getByText('New Name')).toBeTruthy();
    expect(screen.getByText('opening_balance')).toBeTruthy();
    expect(screen.getByText('Losing version')).toBeTruthy();
    expect(screen.getByText('Winning version (current)')).toBeTruthy();

    fireEvent.click(screen.getByText('Restore this version'));

    expect(h.restore).toHaveBeenCalledWith(h.engine, 7);
    expect(screen.getByRole('status').textContent).toContain('was restored');
    // Re-read afterwards, so the operator sees the post-restore state.
    expect(h.all).toHaveBeenCalledTimes(2);
  });

  it('says so when there is nothing to review', () => {
    h.all.mockReturnValueOnce([]);
    render(<SyncConflictLog />);

    expect(screen.getByText(/No conflicts recorded/)).toBeTruthy();
    expect(screen.queryByText('Restore this version')).toBeNull();
  });
});

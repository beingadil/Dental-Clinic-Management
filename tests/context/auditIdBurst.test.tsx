// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import { useTransactionCommands } from '../../src/context/hooks/useTransactionCommands';
import type {
  AccountAdjustment,
  AdvancePayment,
  AuditEvent,
  Invoice,
  JournalEntry,
  ReconciliationItem,
  UserProfile,
} from '../../src/types';

/**
 * ML-11 remainder: audit ids minted inline as `aud-${Date.now()}` collide when
 * two audit rows are written in one handler (or two handlers in the same
 * millisecond). `syncCore` dedupes `audit_events` by id, so the second line is
 * silently dropped. The monotonic `nextAuditId()` from transactionDomain is
 * the one minter.
 */

describe('burst audit ids are unique (ML-11)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('transaction commands mint distinct ids for two audit rows in one tick', () => {
    const { result } = renderHook(() => {
      const [invoices, setInvoices] = useState<Invoice[]>([]);
      const [advancePayments, setAdvancePayments] = useState<AdvancePayment[]>([]);
      const [accountAdjustments, setAccountAdjustments] = useState<AccountAdjustment[]>([]);
      const [journalEntries, setJournalEntries] = useState<JournalEntry[]>([]);
      const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
      const [reconciliationItems, setReconciliationItems] = useState<ReconciliationItem[]>([]);

      const api = useTransactionCommands({
        labs: [],
        invoices,
        setInvoices,
        advancePayments,
        setAdvancePayments,
        accountAdjustments,
        setAccountAdjustments,
        journalEntries,
        setJournalEntries,
        auditEvents,
        setAuditEvents,
        reconciliationItems,
        setReconciliationItems,
        allPayments: [],
        actorName: 'Auditor',
        user: null,
        pushNotifications: () => {},
        genId: (prefix: string) => `${prefix}-1`,
        saveVoucherToSystem: () => ({}),
      } as never);

      return { api, auditEvents };
    });

    // One millisecond, two different money actions: the collision case.
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    act(() => {
      result.current.api.reconcileItemV2('rec-1', 'matched');
      result.current.api.flagReconciliationExceptionV2('rec-2', 'amount mismatch');
    });

    const ids = result.current.auditEvents.map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('auth commands mint distinct ids for two audit rows in one tick', async () => {
    const SQL = await initSqlJs();
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate(MIGRATIONS);
    setDatabase(engine);

    const admin = {
      id: 'admin-1',
      name: 'Admin',
      username: 'admin',
      role: 'Super Admin',
      isSuperAdmin: true,
      permissions: ['users:manage'],
    } as unknown as UserProfile;

    const { result } = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(admin);
      const [users, setUsers] = useState<UserProfile[]>([admin]);
      const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
      const loginBackoffState = useRef(new Map());

      const api = useAuthDomain({
        user,
        setUser,
        users,
        setUsers,
        setCurrentView: () => {},
        loginBackoffState,
        showToast: () => {},
        genId: (prefix: string) => `${prefix}-1`,
        onAtRestMigration: () => {},
        snapshot: {} as never,
        setAuditEvents,
        refreshIntegrityReport: () => {},
      } as never);

      return { api, auditEvents };
    });

    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    await act(async () => {
      void result.current.api.updateUser('admin-1', { name: 'Admin One' });
      void result.current.api.updateUser('admin-1', { name: 'Admin Two' });
    });

    const ids = result.current.auditEvents.map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import type { DentalLab } from '../../src/types';

/**
 * ML-13: a generic adjustment (credit note / debit / refund) is a ledger
 * document, not just a row. Recording one must post its balanced journal and
 * write the audit line; correcting it must rewrite the same journal in place;
 * deleting it must retire the journal while KEEPING the audit trail.
 *
 * The planners in `adjustmentDomain` are unit-tested; this is the end-to-end
 * half: AppContext must actually consume them.
 */

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const Probe: React.FC = () => {
  latest = useApp();
  return null;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(() => {
  cleanup();
  latest = null;
});

const boot = async () => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(latest).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

let clinicSeq = 0;
const makeLab = (): DentalLab => {
  let lab: DentalLab | null = null;
  clinicSeq += 1;
  act(() => {
    lab = app().addLab({
      name: `Adjustment Clinic ${clinicSeq}`,
      contact_person: 'Dr Ledger',
      phone: '0300-0000000',
      email: `adj${clinicSeq}@example.test`,
      address: '1 Ledger Street',
    });
  });
  return lab!;
};

const journalOf = (id?: string) => app().journalEntries.find((j) => j.id === id);
const auditsFor = (action: string, entityId: string) =>
  app().auditEvents.filter((e) => e.action === action && e.entity_id === entityId);

describe('adjustment lifecycle posts journals and audits (ML-13)', () => {
  it('posts a balanced journal and an audit row when an adjustment is recorded', async () => {
    await boot();
    const lab = makeLab();

    let created: ReturnType<App['recordAccountAdjustment']> | null = null;
    act(() => {
      created = app().recordAccountAdjustment(lab.id, 'credit_note', 5000, 'Goodwill credit');
    });
    const adj = created!;

    // The stored row carries its posting, so update/delete can find it again.
    const stored = app().accountAdjustments.find((a) => a.id === adj.id)!;
    expect(stored.journal_id).toBeTruthy();

    const journal = journalOf(stored.journal_id)!;
    expect(journal).toBeTruthy();
    expect(journal.reference_type).toBe('adjustment');
    expect(journal.reference_id).toBe(adj.id);
    expect(journal.reference_number).toBe(adj.adjustment_number);
    const debit = journal.lines.reduce((sum, l) => sum + l.debit, 0);
    const credit = journal.lines.reduce((sum, l) => sum + l.credit, 0);
    expect(debit).toBe(5000);
    expect(credit).toBe(5000);

    const audits = auditsFor('ADJUSTMENT_RECORDED', adj.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].entity_type).toBe('account_adjustment');
    expect(audits[0].new_state).toMatchObject({ amount: 5000, type: 'credit_note' });
  });

  it('rewrites the same journal in place and audits old → new on correction', async () => {
    await boot();
    const lab = makeLab();

    let created: ReturnType<App['recordAccountAdjustment']> | null = null;
    act(() => {
      created = app().recordAccountAdjustment(lab.id, 'credit_note', 5000, 'Goodwill credit');
    });
    const adj = created!;
    const journalId = app().accountAdjustments.find((a) => a.id === adj.id)!.journal_id!;

    let ok = false;
    act(() => {
      ok = app().updateAccountAdjustment(adj.id, { amount: 3000, reason: 'corrected amount' });
    });
    expect(ok).toBe(true);

    const stored = app().accountAdjustments.find((a) => a.id === adj.id)!;
    expect(stored.amount).toBe(3000);
    expect(stored.journal_id).toBe(journalId);
    // One posting, corrected - not a second journal.
    expect(app().journalEntries.filter((j) => j.reference_id === adj.id)).toHaveLength(1);
    const journal = journalOf(journalId)!;
    expect(journal.lines.reduce((sum, l) => sum + l.debit, 0)).toBe(3000);

    const audits = auditsFor('ADJUSTMENT_UPDATED', adj.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].old_state).toMatchObject({ amount: 5000 });
    expect(audits[0].new_state).toMatchObject({ amount: 3000 });
  });

  it('removes the journal but keeps the audit line when an adjustment is deleted', async () => {
    await boot();
    const lab = makeLab();

    let created: ReturnType<App['recordAccountAdjustment']> | null = null;
    act(() => {
      created = app().recordAccountAdjustment(lab.id, 'credit_note', 700, 'Small credit');
    });
    const adj = created!;
    const journalId = app().accountAdjustments.find((a) => a.id === adj.id)!.journal_id!;
    expect(journalOf(journalId)).toBeTruthy();

    let ok = false;
    act(() => {
      ok = app().deleteAccountAdjustment(adj.id);
    });
    expect(ok).toBe(true);

    expect(app().accountAdjustments.find((a) => a.id === adj.id)).toBeUndefined();
    expect(journalOf(journalId)).toBeUndefined();
    const audits = auditsFor('ADJUSTMENT_DELETED', adj.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].old_state).toMatchObject({ amount: 700 });
  });
});

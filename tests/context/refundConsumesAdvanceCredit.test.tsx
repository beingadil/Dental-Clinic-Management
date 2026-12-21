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
 * A refund returns held advance credit to the clinic in cash. If the wallet is
 * not drawn down by the same amount, the clinic has the cash AND the credit,
 * and can spend the refunded advance a second time on an invoice. Refunds are
 * FIFO across the clinic's deposits, and a refund with no credit behind it is
 * refused instead of conjuring a negative wallet.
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
      name: `Refund Clinic ${clinicSeq}`,
      contact_person: 'Dr Refund',
      phone: '0300-0000000',
      email: `refund${clinicSeq}@example.test`,
      address: '1 Refund Street',
    });
  });
  return lab!;
};

const deposit = (labId: string, amount: number, date: string) => {
  act(() => {
    app().recordAdvanceDepositV2({ clinicId: labId, amount, method: 'cash', date });
  });
};

const walletRows = (labId: string) =>
  app().advancePayments.filter((a) => a.lab_id === labId);

const walletTotal = (labId: string) =>
  walletRows(labId).reduce((sum, a) => sum + (a.remaining_amount || 0), 0);

describe('a refund consumes held advance credit (ML-03 = BILL-08)', () => {
  it('FIFO-deducts the wallet, oldest deposit first', async () => {
    await boot();
    const lab = makeLab();
    deposit(lab.id, 6000, '2026-01-05');
    deposit(lab.id, 4000, '2026-02-10');
    expect(walletTotal(lab.id)).toBe(10000);

    act(() => {
      app().recordAccountAdjustment(lab.id, 'refund', 5000, 'Excess advance returned');
    });

    const older = walletRows(lab.id).find((a) => a.payment_date === '2026-01-05')!;
    const newer = walletRows(lab.id).find((a) => a.payment_date === '2026-02-10')!;
    // Oldest credit is spent first; the newer deposit is untouched.
    expect(older.remaining_amount).toBe(1000);
    expect(older.allocated_amount).toBe(5000);
    expect(newer.remaining_amount).toBe(4000);
    expect(walletTotal(lab.id)).toBe(5000);
  });

  it('blocks a refund when the clinic holds no advance credit', async () => {
    await boot();
    const lab = makeLab();

    expect(() =>
      act(() => {
        app().recordAccountAdjustment(lab.id, 'refund', 1000, 'No source');
      }),
    ).toThrow(/credit/i);

    expect(app().accountAdjustments.filter((a) => a.lab_id === lab.id)).toHaveLength(0);
    expect(walletTotal(lab.id)).toBe(0);
  });

  it('blocks a refund larger than the held credit', async () => {
    await boot();
    const lab = makeLab();
    deposit(lab.id, 2000, '2026-01-05');

    expect(() =>
      act(() => {
        app().recordAccountAdjustment(lab.id, 'refund', 2500, 'More than held');
      }),
    ).toThrow(/credit/i);

    expect(app().accountAdjustments.filter((a) => a.lab_id === lab.id)).toHaveLength(0);
    expect(walletTotal(lab.id)).toBe(2000);
  });
});

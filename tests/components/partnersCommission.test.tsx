// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The two tabs decide who gets paid and record that they were. The maths has its
 * own suite (`tests/services/commission.test.ts`); this file drives the surfaces:
 * a partner can be created, a clinic assigned to exactly one owner, a payout
 * recorded and then reopened only through the typed gate.
 */

const store = vi.hoisted(() => ({
  persons: [] as any[],
  assignments: {} as Record<string, { personId: string | null; rateOverride?: number | null }>,
  payouts: [] as any[],
  logs: [] as any[],
}));

const today = (() => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
})();

vi.mock('../../src/services/persons', () => {
  const loadPersons = () => store.persons;
  const loadAssignments = () => store.assignments;
  return {
    loadPersons,
    loadAssignments,
    newPersonId: () => 'per_test_1',
    savePersons: (next: any[]) => {
      store.persons = next;
      return true;
    },
    saveAssignments: (next: Record<string, any>) => {
      store.assignments = next;
      return true;
    },
    personForLab: (labId: string) => {
      const id = store.assignments[labId]?.personId;
      return id ? store.persons.find((person) => person.id === id) ?? null : null;
    },
    effectiveRate: (labId: string) => {
      const assignment = store.assignments[labId];
      const person = assignment?.personId
        ? store.persons.find((candidate) => candidate.id === assignment.personId)
        : null;
      if (!person) return 0;
      if (person.rateScope === 'clinic' && assignment?.rateOverride != null) return assignment.rateOverride;
      return person.commissionRate;
    },
    commissionFor: (billed: number, rate: number) => Math.round((billed * rate) / 100),
  };
});

vi.mock('../../src/db/repos', () => {
  const commissionPayoutsRepo = {
    all: () => store.payouts,
    byId: (id: string) => store.payouts.find((row) => row.id === id),
    byPersonPeriod: (personId: string, periodKey: string) =>
      store.payouts.find((row) => row.personId === personId && row.periodKey === periodKey),
    insert: (row: any) => {
      const stored = { ...row, id: `cp_${store.payouts.length + 1}` };
      store.payouts = [...store.payouts, stored];
      return stored;
    },
    update: () => undefined,
    delete: (id: string) => {
      store.payouts = store.payouts.filter((row) => row.id !== id);
    },
  };
  return {
    commissionPayoutsRepo,
    auditRepo: {
      log: (event: any) => {
        store.logs.push(event);
        return event;
      },
    },
  };
});

const app = vi.hoisted(() => ({
  labs: [
    { id: 'lab-1', name: 'Alpha Clinic' },
    { id: 'lab-2', name: 'Beta Dental' },
  ],
  invoices: [] as any[],
  accountAdjustments: [] as any[],
  user: { id: 'u1', name: 'Mateen', role: 'Super Admin' } as any,
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: app.labs,
    invoices: app.invoices,
    accountAdjustments: app.accountAdjustments,
    user: app.user,
    showToast: () => undefined,
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { buildMonthPeriods } from '../../src/services/commission';
import { PartnersTab } from '../../src/components/billing/PartnersTab';
import { CommissionTab } from '../../src/components/billing/CommissionTab';

/** 'YYYY-MM' for n months before the current one. */
const monthAgo = (n: number) => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const partner = (over: Record<string, unknown> = {}) => ({
  id: 'per-1',
  name: 'Imran',
  contact: '0300 1234567',
  commissionRate: 5,
  rateScope: 'person',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...over,
});

const READ_ONLY = {
  id: 'u2',
  name: 'Auditor',
  role: 'Audit Checker',
  permissions: ['reports:view', 'ledger:view', 'audit:view'],
} as any;

beforeEach(() => {
  localStorage.clear();
  store.persons = [];
  store.assignments = {};
  store.payouts = [];
  store.logs = [];
  app.invoices = [];
  app.accountAdjustments = [];
  app.user = { id: 'u1', name: 'Mateen', role: 'Super Admin' };
});

afterEach(cleanup);

describe('Partners tab', () => {
  it('a read-only role sees the register but no write controls', () => {
    app.user = READ_ONLY;

    render(<PartnersTab />);

    expect((screen.getByRole('button', { name: /new partner/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /link a clinic/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('explains the register when nothing is set up yet', () => {
    render(<PartnersTab />);
    expect(screen.getByText('No partners yet')).toBeTruthy();
    expect(screen.getAllByText(/earns no commission/i).length).toBeGreaterThan(0);
  });

  it('names clinics with no partner as the default owner\u2019s, not a partner\u2019s', () => {
    render(<PartnersTab />);

    expect(screen.getByText(/2 clinics not linked to a partner/i)).toBeTruthy();
    /* They are not unowned: they are the practice's own, which is a real owner
       in every report. Named as such, and never as a partner's. */
    expect(screen.getByText(/belong to owner \(default\)/i)).toBeTruthy();
    expect(screen.getByText('Alpha Clinic, Beta Dental')).toBeTruthy();
    expect(screen.getByText('No partners yet')).toBeTruthy();
  });

  it('hands a clinic back to the default owner from the link dialog', async () => {
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    render(<PartnersTab />);

    // The only unlinked clinic is Beta Dental, so the dialog has to be reachable
    // even though the owner already holds one.
    fireEvent.click(screen.getByRole('button', { name: /link a clinic/i }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByLabelText(/^partner or owner/i));
    fireEvent.click(await screen.findByRole('option', { name: /^Owner \(default\)/ }));
    fireEvent.click(within(dialog).getByLabelText(/^clinic/i));
    fireEvent.click(await screen.findByRole('option', { name: /^Alpha Clinic/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /^link clinic$/i }));

    // Ownership is `person_id = null` — the row stays the single source of truth.
    await waitFor(() => expect(store.assignments['lab-1']?.personId).toBeNull());
  });

  it('links one clinic to a partner only when asked, and writes it immediately', async () => {
    store.persons = [partner()];
    render(<PartnersTab />);

    expect(screen.queryByText('Alpha Clinic')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /link a clinic/i }));

    const dialog = await screen.findByRole('dialog');
    // The lists are the app's glass dropdowns: open the trigger, click the row.
    fireEvent.click(within(dialog).getByLabelText(/^clinic/i));
    fireEvent.click(await screen.findByRole('option', { name: /^Beta Dental/ }));
    fireEvent.click(within(dialog).getByLabelText(/^partner or owner/i));
    fireEvent.click(await screen.findByRole('option', { name: 'Imran' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /^link clinic$/i }));

    await waitFor(() => expect(store.assignments['lab-2']?.personId).toBe('per-1'));
    await waitFor(() => expect(screen.getByText(/1 clinic not linked to a partner/i)).toBeTruthy());
  });

  it("does not offer another partner's clinics until asked", async () => {
    store.persons = [partner(), partner({ id: 'per-2', name: 'Sara', commissionRate: 4 })];
    store.assignments = { 'lab-2': { personId: 'per-2' } };
    render(<PartnersTab />);

    fireEvent.click(screen.getAllByRole('button', { name: /^clinics$/i })[0]);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Alpha Clinic')).toBeTruthy();
    expect(within(dialog).queryByText('Beta Dental')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: /show 1 owned by others/i }));
    await waitFor(() => expect(within(dialog).getByText('Beta Dental')).toBeTruthy());
  });

  it('creates a partner with a name, contact and rate', async () => {
    render(<PartnersTab />);
    fireEvent.click(screen.getByRole('button', { name: /add the first partner/i }));

    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Imran' } });
    fireEvent.change(screen.getByLabelText(/^contact/i), { target: { value: '0300 1234567' } });
    fireEvent.change(screen.getByLabelText(/default commission rate/i), { target: { value: '7.5' } });
    fireEvent.click(screen.getByRole('button', { name: /^add partner$/i }));

    await waitFor(() => expect(screen.getAllByText('Imran').length).toBeGreaterThan(0));
    expect(store.persons).toHaveLength(1);
    expect(store.persons[0]).toMatchObject({ name: 'Imran', commissionRate: 7.5, contact: '0300 1234567' });
    expect(screen.getByText('7.5%')).toBeTruthy();
  });

  it('refuses a partner with no name instead of saving a blank row', async () => {
    render(<PartnersTab />);
    fireEvent.click(screen.getByRole('button', { name: /add the first partner/i }));
    fireEvent.click(screen.getByRole('button', { name: /^add partner$/i }));
    await waitFor(() => expect(screen.getByText(/needs a name/i)).toBeTruthy());
    expect(store.persons).toHaveLength(0);
  });

  it('assigns a clinic through the draft, only writing on save', async () => {
    store.persons = [partner()];
    render(<PartnersTab />);

    fireEvent.click(screen.getByRole('button', { name: /^clinics$/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /assign alpha clinic/i }));

    // Draft only: nothing written until the save.
    expect(store.assignments['lab-1']?.personId).toBeUndefined();

    fireEvent.click(screen.getAllByRole('button', { name: /save assignments/i })[0]);
    await waitFor(() => expect(store.assignments['lab-1']?.personId).toBe('per-1'));
  });

  it('gates deleting a partner behind the typed word', async () => {
    store.persons = [partner()];
    render(<PartnersTab />);

    fireEvent.click(screen.getByRole('button', { name: /delete imran/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/become unassigned/i)).toBeTruthy();

    const confirm = within(dialog).getByRole('button', { name: /delete partner/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'DELETE' } });
    await waitFor(() => expect((within(dialog).getByRole('button', { name: /delete partner/i }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('Commission tab', () => {
  it('a read-only role can read the statement but cannot settle it', () => {
    app.user = READ_ONLY;
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    app.invoices = [
      {
        id: 'inv-1',
        lab_id: 'lab-1',
        lab_name: 'Alpha Clinic',
        final_amount: 100000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p1', invoice_id: 'inv-1', amount: 40000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];

    render(<CommissionTab />);

    const table = screen.getByRole('table');
    const row = within(table).getAllByText('Imran')[0].closest('tr')!;
    expect((within(row).getByRole('button', { name: /mark paid/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('pays on collected money and shows billed beside it', () => {
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    app.invoices = [
      {
        id: 'inv-1',
        lab_id: 'lab-1',
        lab_name: 'Alpha Clinic',
        final_amount: 100000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p1', invoice_id: 'inv-1', amount: 40000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];

    render(<CommissionTab />);

    const table = screen.getByRole('table');
    const row = within(table).getAllByText('Imran')[0].closest('tr')!;
    expect(within(row).getByText(/PKR\s*100,000/)).toBeTruthy();
    expect(within(row).getByText(/PKR\s*40,000/)).toBeTruthy();
    expect(within(row).getByText(/PKR\s*2,000/)).toBeTruthy(); // 5% of collected, never of billed
    expect(within(row).getByRole('button', { name: /mark paid/i })).toBeTruthy();
  });

  it('shows only the periods with activity, keeping empty ones one click away', () => {
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    app.invoices = [
      {
        id: 'inv-1',
        lab_id: 'lab-1',
        lab_name: 'Alpha Clinic',
        final_amount: 100000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p1', invoice_id: 'inv-1', amount: 40000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];

    render(<CommissionTab />);

    // The statement opens on the month that needs closing. Ask for six calendar
    // months of closings and five of them are empty — they stay out of the way.
    // A month grid, and a typed field inside it for the exact month.
    fireEvent.click(screen.getByLabelText('Closings from'));
    fireEvent.change(screen.getByLabelText('Closings from value'), { target: { value: monthAgo(5) } });

    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(screen.getByText(/5 with none/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /show 5 empty/i }));
    expect(screen.getAllByText('No clinic was billed or paid in this period.')).toHaveLength(5);
  });

  it('chooses the closings start from a month grid, not a browser spinner', () => {
    render(<CommissionTab />);
    fireEvent.click(screen.getByLabelText('Closings from'));

    // Twelve months for the year on screen, plus the two shortcuts.
    const grid = screen.getByRole('dialog', { name: /closings from/i });
    expect(within(grid).getAllByRole('button', { name: /^[A-Z][a-z]+ \d{4}$/ })).toHaveLength(12);

    fireEvent.click(within(grid).getByRole('button', { name: /last month/i }));
    const last = monthAgo(1);
    const shortName = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][
      Number(last.slice(5, 7)) - 1
    ];
    // The choice reached the statement's closing start, and the grid closed.
    expect(screen.getByLabelText('Closings from').textContent).toContain(`${shortName} ${last.slice(0, 4)}`);
    expect(screen.queryByRole('dialog', { name: /closings from/i })).toBeNull();
  });

  it('records a payout, then settles the row and writes an audit entry', async () => {
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    app.invoices = [
      {
        id: 'inv-1',
        lab_id: 'lab-1',
        lab_name: 'Alpha Clinic',
        final_amount: 100000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p1', invoice_id: 'inv-1', amount: 40000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];

    render(<CommissionTab />);
    fireEvent.click(screen.getAllByRole('button', { name: /mark paid/i })[0]);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /record payout/i }));

    await waitFor(() => expect(screen.getAllByText(/^Paid /).length).toBeGreaterThan(0));
    expect(store.payouts).toHaveLength(1);
    expect(store.payouts[0]).toMatchObject({ personId: 'per-1', amount: 2000, collected: 40000, rate: 5 });
    expect(store.logs.some((entry) => entry.action === 'commission.payout.recorded')).toBe(true);
    expect(screen.queryByRole('button', { name: /mark paid/i })).toBeNull();
  });

  it('reopens a payout only through the typed gate, with an audit entry', async () => {
    store.persons = [partner()];
    store.assignments = { 'lab-1': { personId: 'per-1' } };
    app.invoices = [
      {
        id: 'inv-1',
        lab_id: 'lab-1',
        lab_name: 'Alpha Clinic',
        final_amount: 40000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p1', invoice_id: 'inv-1', amount: 40000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];
    /* The seeded payout has to sit in the period the statement actually shows,
       which is the CURRENT calendar month — the month being closed. */
    const currentPeriod = buildMonthPeriods(today.slice(0, 7))[0];
    const currentKey = currentPeriod.key;
    store.payouts = [
      {
        id: 'cp-1',
        personId: 'per-1',
        periodKey: currentKey,
        periodStart: currentPeriod.start,
        periodEnd: currentPeriod.end,
        billed: 0,
        collected: 40000,
        rate: 5,
        amount: 2000,
        paidOn: '2026-10-10',
        createdAt: '2026-10-10',
      },
    ];

    render(<CommissionTab />);
    const reopen = await screen.findByRole('button', { name: /reopen/i });
    fireEvent.click(reopen);

    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: /reopen payout/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'UNDO' } });
    await waitFor(() =>
      expect((within(dialog).getByRole('button', { name: /reopen payout/i }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: /reopen payout/i }));

    await waitFor(() => expect(store.payouts).toHaveLength(0));
    expect(store.logs.some((entry) => entry.action === 'commission.payout.removed')).toBe(true);
  });

  it('points at Partners when there is nobody to pay, instead of showing an empty table', () => {
    const onOpenPartners = vi.fn();
    render(<CommissionTab onOpenPartners={onOpenPartners} />);

    expect(screen.getByText('Nobody owns a clinic yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /open partners/i }));
    expect(onOpenPartners).toHaveBeenCalledTimes(1);
  });

  it('never offers to pay a clinic that has no partner', () => {
    store.persons = [partner()];
    store.assignments = {};
    app.invoices = [
      {
        id: 'inv-2',
        lab_id: 'lab-2',
        lab_name: 'Beta Dental',
        final_amount: 50000,
        issue_date: today,
        created_at: today,
        payments: [
          { id: 'p2', invoice_id: 'inv-2', amount: 50000, payment_date: today, payment_type: 'payment', recorded_by: 'T' },
        ],
      },
    ];

    render(<CommissionTab />);
    expect(screen.getAllByText(/not payable/i).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /mark paid/i })).toBeNull();
  });
});

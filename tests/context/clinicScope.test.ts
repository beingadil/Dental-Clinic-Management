import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  allowedLabIdsFor,
  buildClinicScope,
  scopeToClinics,
} from '../../src/context/AppContext';
import type {
  AccountAdjustment,
  AdvancePayment,
  AuditEvent,
  CaseAttachment,
  CaseNote,
  DentalCase,
  DentalLab,
  Invoice,
  JournalEntry,
  PaymentRecord,
  QcInspection,
  ReconciliationItem,
  SavedVoucher,
  UserProfile,
} from '../../src/types';

/**
 * Clinic scope (RBAC v2) is advertised as least-privilege isolation, but it
 * only filtered labs/invoices/advances/adjustments while cases, payments,
 * notes, attachments, QC, vouchers, journal and audit stayed raw on the
 * context. A user assigned to clinic A could read every clinic's PHI.
 *
 * The provider needs a database, a session and an unlocked key to log in, so
 * the scoping decision is extracted into pure helpers: this file proves the
 * helpers drop out-of-scope rows for every clinic-owned collection, and pins
 * the context wiring so a future collection cannot be exposed raw again.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const APP_CONTEXT = readFileSync(`${ROOT}src/context/AppContext.tsx`, 'utf8');

// ── fixtures ────────────────────────────────────────────────────────────────

const lab = (id: string): DentalLab =>
  ({ id, name: `Clinic ${id}`, doctor_name: `Dr ${id}` }) as unknown as DentalLab;

const dentalCase = (id: string, labId: string): DentalCase =>
  ({
    id,
    lab_id: labId,
    lab_name: `Clinic ${labId}`,
    case_number: `DS-${id}`,
    patient_name: `Patient ${id}`,
    doctor_name: `Dr ${labId}`,
    status: 'received',
  }) as unknown as DentalCase;

const payment = (id: string, invoiceId: string, labId: string | undefined, amount: number): PaymentRecord =>
  ({
    id,
    invoice_id: invoiceId,
    lab_id: labId,
    amount,
    payment_method: 'cash',
    payment_date: '2026-12-01',
    recorded_by: 'tester',
  }) as unknown as PaymentRecord;

const invoice = (id: string, labId: string | undefined, payments: PaymentRecord[]): Invoice =>
  ({
    id,
    invoice_number: `INV-${id}`,
    lab_id: labId,
    lab_name: labId ? `Clinic ${labId}` : undefined,
    case_id: `case-${id}`,
    case_number: `DS-${id}`,
    amount: 1000,
    discount: 0,
    final_amount: 1000,
    amount_paid: 0,
    payment_status: 'unpaid',
    created_at: '2026-12-01',
    payments,
  }) as unknown as Invoice;

const note = (id: string, caseId: string): CaseNote => ({
  id,
  case_id: caseId,
  note_text: `note ${id}`,
  author: 'tester',
  created_at: '2026-12-01',
});

const attachment = (id: string, caseId: string): CaseAttachment => ({
  id,
  case_id: caseId,
  filename: `${id}.png`,
  file_type: 'image/png',
  file_url: 'data:image/png;base64,AA==',
  uploaded_at: '2026-12-01',
  uploaded_by: 'tester',
});

const audit = (id: string, entityType: string, entityId: string): AuditEvent => ({
  id,
  timestamp: '2026-12-01T00:00:00.000Z',
  actor: 'tester',
  action: 'test',
  entity_type: entityType,
  entity_id: entityId,
  entity_ref: entityId,
});

const user = (patch: Partial<UserProfile>): UserProfile =>
  ({ id: 'u1', username: 'u1', email: '', name: 'User One', role: 'Admin', ...patch }) as UserProfile;

/** Two clinics' worth of every clinic-owned collection that reaches the context. */
const clinicFixture = (allowedLabIds: Set<string> | null) => ({
  allowedLabIds,
  labs: [lab('lab-A'), lab('lab-B')],
  invoices: [
    invoice('inv-A', 'lab-A', [payment('pay-A1', 'inv-A', 'lab-A', 100)]),
    invoice('inv-B', 'lab-B', [payment('pay-B1', 'inv-B', 'lab-B', 900)]),
    invoice('inv-legacy', undefined, []),
  ],
  advancePayments: [
    { id: 'adv-A', lab_id: 'lab-A' },
    { id: 'adv-B', lab_id: 'lab-B' },
  ] as AdvancePayment[],
  accountAdjustments: [
    { id: 'adj-A', lab_id: 'lab-A' },
    { id: 'adj-B', lab_id: 'lab-B' },
  ] as AccountAdjustment[],
  cases: [dentalCase('case-A', 'lab-A'), dentalCase('case-B', 'lab-B')],
  caseNotes: { 'case-A': [note('note-A', 'case-A')], 'case-B': [note('note-B', 'case-B')] },
  caseAttachments: {
    'case-A': [attachment('att-A', 'case-A')],
    'case-B': [attachment('att-B', 'case-B')],
  },
  qcInspections: [
    { id: 'qc-A', case_id: 'case-A' },
    { id: 'qc-B', case_id: 'case-B' },
  ] as QcInspection[],
  savedVouchers: [
    { id: 'v-A', case_id: 'case-A' },
    { id: 'v-B', case_id: 'case-B' },
  ] as SavedVoucher[],
  journalEntries: [
    { id: 'j-A', lab_id: 'lab-A' },
    { id: 'j-B', lab_id: 'lab-B' },
  ] as JournalEntry[],
  auditEvents: [
    audit('aud-case-A', 'case', 'case-A'),
    audit('aud-lab-A', 'DentalLab', 'lab-A'),
    audit('aud-case-B', 'case', 'case-B'),
    audit('aud-invoice-B', 'Invoice', 'inv-B'),
    audit('aud-lab-B', 'DentalLab', 'lab-B'),
    audit('aud-user', 'user', 'usr-1'),
  ],
  reconciliationItems: [
    { id: 'rec-A', lab_id: 'lab-A' },
    { id: 'rec-B', lab_id: 'lab-B' },
  ] as ReconciliationItem[],
});

// ── the scope decision ─────────────────────────────────────────────────────

describe('allowedLabIdsFor', () => {
  it('leaves the user unrestricted when there is no user, no assignment, or a super admin', () => {
    expect(allowedLabIdsFor(null)).toBeNull();
    expect(allowedLabIdsFor(user({ clinic_ids: [] }))).toBeNull();
    expect(allowedLabIdsFor(user({ isSuperAdmin: true, clinic_ids: ['lab-A'] }))).toBeNull();
  });

  it('narrows to exactly the assigned clinics', () => {
    const ids = allowedLabIdsFor(user({ clinic_ids: ['lab-A', 'lab-B'] }));
    expect(ids).not.toBeNull();
    expect([...ids!]).toEqual(['lab-A', 'lab-B']);
  });
});

describe('scopeToClinics', () => {
  it('drops cases and payments whose clinic the user is not assigned to', () => {
    const cases = [dentalCase('case-A', 'lab-A'), dentalCase('case-B', 'lab-B')];
    const payments = [payment('pay-A', 'inv-A', 'lab-A', 10), payment('pay-B', 'inv-B', 'lab-B', 20)];

    expect(scopeToClinics(cases, new Set(['lab-A']), (c) => c.lab_id).map((c) => c.id)).toEqual(['case-A']);
    expect(scopeToClinics(payments, new Set(['lab-A']), (p) => p.lab_id).map((p) => p.id)).toEqual(['pay-A']);
  });

  it('returns the collection untouched when the user is unrestricted', () => {
    const cases = [dentalCase('case-A', 'lab-A'), dentalCase('case-B', 'lab-B')];
    expect(scopeToClinics(cases, null, (c) => c.lab_id)).toBe(cases);
  });

  it('keeps legacy rows with no clinic only when asked to', () => {
    const rows = [{ id: 'legacy' }, { id: 'b', lab_id: 'lab-B' }];
    const labIdOf = (row: { lab_id?: string }) => row.lab_id;

    expect(scopeToClinics(rows, new Set(['lab-A']), labIdOf)).toEqual([]);
    expect(
      scopeToClinics(rows, new Set(['lab-A']), labIdOf, { keepUnassigned: true }).map((r) => r.id),
    ).toEqual(['legacy']);
  });
});

describe('buildClinicScope', () => {
  it('scopes every clinic-owned collection to the assigned clinic', () => {
    const scoped = buildClinicScope(clinicFixture(new Set(['lab-A'])));

    expect(scoped.labs.map((x) => x.id)).toEqual(['lab-A']);
    expect(scoped.cases.map((x) => x.id)).toEqual(['case-A']);
    // Legacy invoices without a clinic stay visible, matching the old rule.
    expect(scoped.invoices.map((x) => x.id)).toEqual(['inv-A', 'inv-legacy']);
    // Payments are derived from the scoped invoices, never from the raw list.
    expect(scoped.allPayments.map((x) => x.id)).toEqual(['pay-A1']);
    expect(scoped.advancePayments.map((x) => x.id)).toEqual(['adv-A']);
    expect(scoped.accountAdjustments.map((x) => x.id)).toEqual(['adj-A']);
    expect(Object.keys(scoped.caseNotes)).toEqual(['case-A']);
    expect(Object.keys(scoped.caseAttachments)).toEqual(['case-A']);
    expect(scoped.qcInspections.map((x) => x.id)).toEqual(['qc-A']);
    expect(scoped.savedVouchers.map((x) => x.id)).toEqual(['v-A']);
    expect(scoped.journalEntries.map((x) => x.id)).toEqual(['j-A']);
    expect(scoped.reconciliationItems.map((x) => x.id)).toEqual(['rec-A']);
    // Attributed audit events follow their clinic; unattributable admin
    // events are not shown to a clinic-scoped user.
    expect(scoped.auditEvents.map((x) => x.id)).toEqual(['aud-case-A', 'aud-lab-A']);
  });

  it('returns every collection whole for a super admin or an unassigned user', () => {
    const all = buildClinicScope(clinicFixture(null));

    expect(all.labs).toHaveLength(2);
    expect(all.cases).toHaveLength(2);
    expect(all.invoices).toHaveLength(3);
    expect(all.allPayments).toHaveLength(2);
    expect(Object.keys(all.caseNotes)).toEqual(['case-A', 'case-B']);
    expect(Object.keys(all.caseAttachments)).toEqual(['case-A', 'case-B']);
    expect(all.qcInspections).toHaveLength(2);
    expect(all.savedVouchers).toHaveLength(2);
    expect(all.journalEntries).toHaveLength(2);
    expect(all.auditEvents).toHaveLength(6);
    expect(all.reconciliationItems).toHaveLength(2);
  });
});

// ── the context wiring ────────────────────────────────────────────────────

describe('AppContext exposure', () => {
  const CLINIC_OWNED_FIELDS = [
    'labs',
    'invoices',
    'advancePayments',
    'accountAdjustments',
    'cases',
    'allPayments',
    'caseNotes',
    'caseAttachments',
    'qcInspections',
    'savedVouchers',
    'journalEntries',
    'auditEvents',
    'reconciliationItems',
  ];

  it('publishes the scoped view of every clinic-owned collection', () => {
    for (const field of CLINIC_OWNED_FIELDS) {
      expect(APP_CONTEXT, `${field} must be published from clinicScope`).toMatch(
        new RegExp(`\\b${field}: clinicScope\\.${field}\\b`),
      );
    }
  });

  it('re-checks scope when a case is opened for the detail modal', () => {
    expect(APP_CONTEXT).toMatch(/setSelectedCaseForModal: guardedSetSelectedCaseForModal/);
  });
});

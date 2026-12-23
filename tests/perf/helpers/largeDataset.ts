/**
 * Reusable large synthetic dataset for the perf harness.
 *
 * The shape matches what the app really hands to `syncCollectionsToDb` at the
 * start of a production sync (see `SyncCollections` in src/db/syncCore.ts), so
 * the same object feeds the query counter, the size measurements and the
 * backup/restore timings without a separate fixture per metric.
 *
 * Everything is deterministic: ids, dates and attachment payloads are derived
 * from their index (payload bytes come from a seeded PRNG), so two runs on the
 * same machine produce byte-identical databases and identical query counts.
 *
 * Size knobs are exported so a later wave can scale the database up or down
 * without editing the generator:
 *
 *   PERF_CASES            cases / invoices (default 1000)
 *   PERF_PAYMENTS         payment rows     (default 5000)
 *   PERF_ATTACH_KB        stored bytes per attachment, base64 text (default 40)
 *   PERF_ATTACHMENTS      attachment rows (default = one per case)
 *
 * At the defaults the raw database is ~50 MB, dominated by base64 attachment
 * payloads - the same thing that dominates a real clinic database (audit
 * CASE-15).
 */
import type { SyncCollections } from '../../../src/db/syncCore';

export interface DatasetScale {
  labs: number;
  cases: number;
  invoices: number;
  payments: number;
  advances: number;
  adjustments: number;
  notifications: number;
  auditEvents: number;
  attachments: number;
  /** Stored base64 payload per attachment, in characters. */
  attachmentBytes: number;
}

function envInt(name: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env[name] : undefined;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export const DEFAULT_SCALE: DatasetScale = {
  labs: 20,
  cases: envInt('PERF_CASES', 1000),
  invoices: envInt('PERF_CASES', 1000),
  payments: envInt('PERF_PAYMENTS', 5000),
  advances: 200,
  adjustments: 100,
  notifications: 500,
  auditEvents: 2000,
  attachments: envInt('PERF_ATTACHMENTS', envInt('PERF_CASES', 1000)),
  attachmentBytes: envInt('PERF_ATTACH_KB', 40) * 1024,
};

export interface LargeDataset {
  scale: DatasetScale;
  collections: SyncCollections;
  /** Same rows, flattened for the ledger builders. */
  labs: any[];
  invoices: any[];
  advancePayments: any[];
  accountAdjustments: any[];
  /** Rows the fixture asks the sync to write, per logical table. */
  rows: Record<string, number>;
  /** Total attachment payload, in characters. */
  attachmentChars: number;
}

/** Deterministic 32-bit PRNG - same seed, same bytes, on every platform. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Deterministic pseudo-random base64 payload of `chars` characters. */
function attachmentPayload(chars: number, seed: number): string {
  const rawLen = Math.floor((chars * 3) / 4);
  const rand = mulberry32(seed);
  const bytes = new Uint8Array(rawLen);
  for (let i = 0; i < rawLen; i++) bytes[i] = Math.floor(rand() * 256);
  return toBase64(bytes);
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');
const dateOf = (i: number) => `2026-${pad((i % 12) + 1, 2)}-${pad((i % 27) + 1, 2)}`;
const stampOf = (i: number) => `${dateOf(i)} ${pad(i % 24, 2)}:${pad(i % 60, 2)}:00`;

export function buildLargeDataset(overrides: Partial<DatasetScale> = {}): LargeDataset {
  const scale: DatasetScale = { ...DEFAULT_SCALE, ...overrides };

  // ---- clinics -----------------------------------------------------------
  const labs = Array.from({ length: scale.labs }, (_, i) => ({
    id: `perf-lab-${pad(i + 1, 2)}`,
    name: `Perf Clinic ${pad(i + 1, 2)}`,
    code: `P${pad(i + 1, 3)}`,
    contact_person: `Contact ${i + 1}`,
    phone: `0300-000${pad(i, 3)}`,
    email: `clinic${i + 1}@perf.test`,
    address: `${i + 1} Perf Street`,
    city: 'Lahore',
    doctor_name: `Dr. Perf ${pad(i + 1, 2)}`,
    notes: null,
    rating: 4.5,
    reviews_count: 3,
    opening_balance: 0,
    opening_balance_type: 'debit' as const,
    created_at: stampOf(i),
  }));
  const labOf = (i: number) => labs[i % labs.length];

  // ---- catalog -----------------------------------------------------------
  const caseTypes = Array.from({ length: 8 }, (_, i) => ({
    id: `perf-ct-${i + 1}`,
    name: `Perf Type ${i + 1}`,
    base_price: 4000 + i * 750,
    category: 'crown_bridge',
    lead_time_days: 7,
    warranty_months: 12,
    description: `Perf catalog entry ${i + 1}`,
    created_at: stampOf(i),
  }));
  const typeOf = (i: number) => caseTypes[i % caseTypes.length];

  // ---- cases -------------------------------------------------------------
  const cases: any[] = [];
  const caseNotes: Record<string, any[]> = {};
  const caseAttachments: Record<string, any[]> = {};
  let attachmentChars = 0;

  for (let i = 0; i < scale.cases; i++) {
    const n = i + 1;
    const lab = labOf(i);
    const type = typeOf(i);
    const teeth = i % 4 === 0 ? [11, 12, 21] : i % 4 === 1 ? [16, 17] : i % 4 === 2 ? [36, 37, 46, 47] : [11];
    const toothDetails = Object.fromEntries(
      teeth.map((t, j) => [t, { shade: j % 2 ? 'A2' : 'A3', prep_type: j % 2 ? 'crown' : 'bridge', material: 'Zirconia' }]),
    );
    cases.push({
      id: `perf-case-${n}`,
      case_number: `DS-${pad(n, 5)}`,
      patient_name: `Patient ${n}`,
      lab_id: lab.id,
      lab_name: lab.name,
      case_type_id: type.id,
      case_type_name: type.name,
      units_count: teeth.length,
      doctor_name: lab.doctor_name,
      selected_teeth: teeth,
      tooth_details: toothDetails,
      shade: 'A2',
      material: 'Zirconia',
      department: i % 3 === 0 ? 'metal' : 'ceramic',
      delivery_date: dateOf(i + 3),
      received_date: dateOf(i),
      priority: i % 17 === 0 ? 'urgent' : i % 5 === 0 ? 'high' : 'normal',
      price: 5000 + (i % 10) * 100,
      discount: i % 7 === 0 ? 250 : 0,
      final_price: 5000 + (i % 10) * 100 - (i % 7 === 0 ? 250 : 0),
      instructions: `Perf case ${n} instructions`,
      status: i % 6 === 0 ? 'received' : i % 6 === 1 ? 'in_progress' : i % 6 === 2 ? 'qc' : 'delivered',
      created_at: stampOf(i),
      updated_at: stampOf(i + 1),
      history: [
        { id: `perf-hist-${n}-1`, status: 'received', timestamp: stampOf(i), updated_by: 'Perf' },
        ...(i % 3 === 0 ? [{ id: `perf-hist-${n}-2`, status: 'delivered', timestamp: stampOf(i + 2), updated_by: 'Perf' }] : []),
      ],
    });

    if (i % 10 === 0) {
      caseNotes[`perf-case-${n}`] = [
        { id: `perf-note-${n}`, note_text: `Follow-up note for case ${n}`, author: 'Perf', created_at: stampOf(i), updated_at: null },
      ];
    }

    if (i < scale.attachments) {
      const payload = attachmentPayload(scale.attachmentBytes, 0xa000 + i);
      attachmentChars += payload.length;
      caseAttachments[`perf-case-${n}`] = [
        {
          id: `perf-att-${n}`,
          filename: `xray-${n}.jpg`,
          file_type: 'image/jpeg',
          size_bytes: Math.floor((payload.length * 3) / 4),
          checksum: `sha-${n}`,
          description: null,
          file_url: `data:image/jpeg;base64,${payload}`,
          uploaded_at: stampOf(i),
          uploaded_by: 'Perf',
        },
      ];
    }
  }

  // ---- invoices + payments ----------------------------------------------
  const invoices: any[] = [];
  const paymentsPerInvoice = Math.max(1, Math.floor(scale.payments / Math.max(1, scale.invoices)));
  let paymentSeq = 0;
  for (let i = 0; i < scale.invoices; i++) {
    const n = i + 1;
    const cse = cases[i % cases.length];
    const lab = labs[i % labs.length];
    const payments: any[] = [];
    for (let j = 0; j < paymentsPerInvoice && paymentSeq < scale.payments; j++) {
      paymentSeq += 1;
      const pn = paymentSeq;
      payments.push({
        id: `perf-pay-${pn}`,
        payment_number: `PAY-${pad(pn, 5)}`,
        receipt_number: `PAY-${pad(pn, 5)}`,
        invoice_id: `perf-inv-${n}`,
        invoice_number: `INV-${pad(n, 5)}`,
        case_id: cse.id,
        case_number: cse.case_number,
        lab_id: lab.id,
        lab_name: lab.name,
        amount: 1000,
        payment_method: (['cash', 'bank', 'cheque'] as const)[pn % 3],
        payment_date: dateOf(i + j),
        reference_number: `REF-${pn}`,
        notes: null,
        recorded_by: 'Perf',
        payment_type: 'invoice_payment',
        status: 'posted',
        unapplied_amount: 0,
        advance_payment_id: null,
        created_at: stampOf(i + j),
        attachments: [],
        // One allocation every third payment: the table is rebuilt by the
        // sync, so this exercises the parent-existence guard too.
        allocations:
          pn % 3 === 0
            ? [{ id: `perf-alloc-${pn}`, invoice_id: `perf-inv-${n}`, invoice_number: `INV-${pad(n, 5)}`, amount: 1000, allocated_at: stampOf(i + j), allocated_by: 'Perf', notes: null }]
            : [],
      });
    }
    invoices.push({
      id: `perf-inv-${n}`,
      invoice_number: `INV-${pad(n, 5)}`,
      case_id: cse.id,
      case_number: cse.case_number,
      lab_id: lab.id,
      lab_name: lab.name,
      case_type_id: cse.case_type_id,
      case_type_name: cse.case_type_name,
      doctor_name: cse.doctor_name,
      patient_name: cse.patient_name,
      amount: cse.price,
      discount: 0,
      final_amount: cse.final_price,
      amount_paid: payments.reduce((s, p) => s + p.amount, 0),
      payment_status: 'paid',
      status_v2: 'paid',
      issue_date: dateOf(i),
      due_date: dateOf(i + 14),
      journal_id: null,
      credit_notes_total: 0,
      created_at: stampOf(i),
      payments,
    });
  }

  // ---- advances + adjustments -------------------------------------------
  const advancePayments = Array.from({ length: scale.advances }, (_, i) => {
    const lab = labOf(i);
    return {
      id: `perf-adv-${i + 1}`,
      payment_number: `ADV-${pad(i + 1, 5)}`,
      receipt_number: `ADV-${pad(i + 1, 5)}`,
      lab_id: lab.id,
      lab_name: lab.name,
      amount: 2000,
      allocated_amount: 0,
      remaining_amount: 2000,
      payment_method: (['cash', 'bank', 'cheque'] as const)[i % 3],
      payment_date: dateOf(i),
      reference_number: null,
      notes: null,
      recorded_by: 'Perf',
      status: 'available',
      created_at: stampOf(i),
      allocations: [],
      attachments: [],
    };
  });

  const accountAdjustments = Array.from({ length: scale.adjustments }, (_, i) => {
    const lab = labOf(i);
    return {
      id: `perf-adj-${i + 1}`,
      adjustment_number: `CR-${pad(i + 1, 4)}`,
      credit_note_number: `CR-${pad(i + 1, 4)}`,
      lab_id: lab.id,
      lab_name: lab.name,
      type: 'credit_note',
      amount: 500,
      reason: `Perf adjustment ${i + 1}`,
      date: dateOf(i),
      reference_number: null,
      invoice_id: null,
      invoice_number: null,
      notes: null,
      recorded_by: 'Perf',
      approved_by: null,
      status: 'posted',
      created_at: stampOf(i),
      allocations: [],
      attachments: [],
    };
  });

  // ---- journals ----------------------------------------------------------
  // Two entries per invoice/payment pair (issue + receipt), each with the two
  // lines a double-entry record needs. Numbers are globally sequential.
  const journalEntries: any[] = [];
  let journalSeq = 0;
  const addJournal = (date: string, eventType: string, refType: string, refId: string, refNumber: string, lab: any, debit: number) => {
    journalSeq += 1;
    const id = `perf-je-${pad(journalSeq, 6)}`;
    journalEntries.push({
      id,
      journal_number: `JE-${pad(journalSeq, 6)}`,
      date,
      event_type: eventType,
      reference_type: refType,
      reference_id: refId,
      reference_number: refNumber,
      lab_id: lab.id,
      lab_name: lab.name,
      description: `${eventType} ${refNumber}`,
      created_at: `${date} 10:00:00`,
      created_by: 'Perf',
      lines: [
        { id: `${id}-dr`, account_code: '1100', account_name: 'Accounts Receivable', account_type: 'asset', debit, credit: 0, description: null, lab_name: lab.name },
        { id: `${id}-cr`, account_code: eventType === 'payment_received' ? '1010' : '4100', account_name: eventType === 'payment_received' ? 'Cash' : 'Revenue', account_type: eventType === 'payment_received' ? 'asset' : 'revenue', debit: 0, credit: debit, description: null, lab_name: lab.name },
      ],
    });
  };
  invoices.forEach((inv, i) => {
    const lab = labs[i % labs.length];
    addJournal(inv.issue_date, 'invoice_issued', 'invoice', inv.id, inv.invoice_number, lab, inv.final_amount);
    for (const p of inv.payments) {
      addJournal(p.payment_date, 'payment_received', 'payment', p.id, p.payment_number, lab, p.amount);
    }
  });

  // ---- the rest of the collections --------------------------------------
  const notifications = Array.from({ length: scale.notifications }, (_, i) => ({
    id: `perf-notif-${i + 1}`,
    type: 'system',
    title: `Perf notification ${i + 1}`,
    message: `Perf notification body ${i + 1}`,
    case_id: null,
    case_number: null,
    invoice_id: null,
    lab_id: null,
    read: i % 2 === 0,
    is_archived: false,
    priority: i % 5 === 0 ? 'high' : null,
    link_url: null,
    created_at: stampOf(i),
  }));

  const auditEvents = Array.from({ length: scale.auditEvents }, (_, i) => ({
    id: `perf-audit-${i + 1}`,
    timestamp: stampOf(i),
    actor: 'Perf',
    action: i % 3 === 0 ? 'case.update' : i % 3 === 1 ? 'invoice.create' : 'payment.record',
    entity_type: i % 3 === 0 ? 'case' : i % 3 === 1 ? 'invoice' : 'payment',
    entity_id: `perf-entity-${i + 1}`,
    entity_ref: `REF-${i + 1}`,
    reason: null,
    old_state: { status: 'received' },
    new_state: { status: 'delivered' },
    notes: null,
  }));

  const templates = Array.from({ length: 50 }, (_, i) => ({
    id: `perf-tpl-${i + 1}`,
    template_name: `Perf template ${i + 1}`,
    case_type_id: caseTypes[i % caseTypes.length].id,
    case_type_name: caseTypes[i % caseTypes.length].name,
    description: `Template ${i + 1}`,
    selected_teeth: [11, 12],
    shade: 'A2',
    instructions: `Template instructions ${i + 1}`,
    default_priority: 'normal',
    created_at: stampOf(i),
  }));

  const labContacts = Array.from({ length: 40 }, (_, i) => {
    const lab = labOf(i);
    return { id: `perf-lc-${i + 1}`, lab_id: lab.id, name: `Contact ${i + 1}`, phone: `0300-100${pad(i, 3)}`, email: null, role: 'manager', notes: null, is_primary: i % 2 === 0, created_at: stampOf(i) };
  });
  const labAddresses = Array.from({ length: 40 }, (_, i) => {
    const lab = labOf(i);
    return { id: `perf-la-${i + 1}`, lab_id: lab.id, type: 'lab_location', street: `${i + 1} Perf Street`, city: 'Lahore', state: 'Punjab', postal_code: '54000', country: 'PK', is_default: i % 2 === 0, created_at: stampOf(i) };
  });
  const pricingOverrides = Array.from({ length: 100 }, (_, i) => {
    const lab = labOf(i);
    const type = typeOf(i);
    return { id: `perf-po-${i + 1}`, lab_id: lab.id, case_type_id: type.id, case_type_name: type.name, standard_price: type.base_price, custom_price: type.base_price - 100, discount_percentage: 2, effective_date: dateOf(i), created_at: stampOf(i) };
  });
  const labReviews = Array.from({ length: 50 }, (_, i) => {
    const lab = labOf(i);
    return { id: `perf-lr-${i + 1}`, lab_id: lab.id, rating: (i % 5) + 1, review_text: `Review ${i + 1}`, reviewer_name: 'Perf', case_number: `DS-${pad(i + 1, 5)}`, created_at: stampOf(i) };
  });
  const doctorPreferences = Array.from({ length: 40 }, (_, i) => {
    const lab = labOf(i);
    return { id: `perf-dp-${i + 1}`, doctor_name: lab.doctor_name, lab_id: lab.id, lab_name: lab.name, created_at: stampOf(i) };
  });

  const qcInspections = Array.from({ length: 300 }, (_, i) => ({
    id: `perf-qc-${i + 1}`,
    case_id: cases[i % cases.length].id,
    case_number: cases[i % cases.length].case_number,
    inspection_no: 1,
    kind: 'inspection',
    result: i % 5 === 0 ? 'fail' : 'pass',
    reason_code: i % 5 === 0 ? 'shade' : null,
    reason_text: null,
    checklist: null,
    inspector: 'Perf',
    notes: null,
    supersedes_id: null,
    dedupe_key: `perf-qc-key-${i + 1}`,
    created_at: stampOf(i),
  }));

  const reconciliationItems = Array.from({ length: 200 }, (_, i) => ({
    id: `perf-rec-${i + 1}`,
    payment_id: null,
    reference_number: `REF-${i + 1}`,
    method: (['bank', 'cheque', 'cash'] as const)[i % 3],
    amount: 1000,
    date: dateOf(i),
    lab_id: labOf(i).id,
    lab_name: labOf(i).name,
    invoice_id: null,
    invoice_number: null,
    status: i % 4 === 0 ? 'matched' : 'unmatched',
    exception_reason: null,
    notes: null,
    proof_url: null,
    verified_at: null,
    verified_by: null,
    created_at: stampOf(i),
  }));

  const savedVouchers = Array.from({ length: 100 }, (_, i) => ({
    id: `perf-vou-${i + 1}`,
    voucher_number: `VCH-${pad(i + 1, 4)}`,
    voucher_type: i % 2 === 0 ? 'job_slip' : 'invoice',
    case_id: cases[i % cases.length].id,
    case_number: cases[i % cases.length].case_number,
    lab_name: labOf(i).name,
    doctor_name: labOf(i).doctor_name,
    patient_name: `Patient ${i + 1}`,
    case_type_name: typeOf(i).name,
    amount: 5000,
    saved_by: 'Perf',
    notes: null,
    created_at: stampOf(i),
  }));

  const collections: SyncCollections = {
    cases,
    labs,
    caseTypes,
    invoices,
    advancePayments,
    accountAdjustments,
    journalEntries,
    reconciliationItems,
    notifications,
    savedVouchers,
    auditEvents,
    templates,
    labContacts,
    labAddresses,
    pricingOverrides,
    labReviews,
    doctorPreferences,
    caseNotes,
    caseAttachments,
    qcInspections,
  };

  return {
    scale,
    collections,
    labs,
    invoices,
    advancePayments,
    accountAdjustments,
    rows: {
      labs: labs.length,
      case_types: caseTypes.length,
      cases: cases.length,
      invoices: invoices.length,
      payments: paymentSeq,
      journal_entries: journalEntries.length,
      journal_lines: journalEntries.reduce((n, j) => n + j.lines.length, 0),
      attachments: Object.values(caseAttachments).reduce((n, a) => n + a.length, 0),
      advance_payments: advancePayments.length,
      account_adjustments: accountAdjustments.length,
      notifications: notifications.length,
      audit_events: auditEvents.length,
    },
    attachmentChars,
  };
}

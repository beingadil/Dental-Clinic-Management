/**
 * Clinical-detail opt-in (audit J-10).
 *
 * `voice_read_clinical_detail` is an Owner/Super-Admin opt-in. When it is off,
 * no tool may speak or send a patient name, a tooth chart or case
 * instructions — not just the fields one tool happened to remember to gate.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getCaseDetail, getPatientCases, searchPatients } from '../../src/services/voiceTools';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';

const PATIENT = 'Sentinel Patient';
const INSTRUCTIONS = 'SENTINEL-INSTRUCTIONS use zirconia';
const TEETH = [47, 48];

const ctx = (allowClinicalDetail = false) => ({
  labs: [{ id: 'l1', name: 'Mir Dental' }],
  invoices: [{
    id: 'i1', lab_id: 'l1', invoice_number: 'INV-0001', patient_name: PATIENT,
    amount: 1000, final_amount: 1000, amount_paid: 0, payment_status: 'unpaid', created_at: '2026-11-01',
  }],
  advancePayments: [],
  accountAdjustments: [],
  cases: [{
    id: 'c1', case_number: 'DS-0001', patient_name: PATIENT, selected_teeth: TEETH,
    instructions: INSTRUCTIONS, shade: 'A2', material: 'Zirconia', case_type_name: 'Crown',
    status: 'ready', delivery_date: '2026-12-20', priority: 'normal', lab_id: 'l1', history: [],
  }],
  caseNotes: {},
  caseAttachments: {},
  qcInspections: [],
  user: null,
  allowClinicalDetail,
}) as any;

describe('case readers honour the clinical opt-in', () => {
  it('getCaseDetail omits patient name, teeth and instructions when the flag is off', () => {
    const out = getCaseDetail(ctx(false), 'DS-0001');
    expect(out).toContain('DS-0001');
    expect(out).toContain('ready');
    expect(out).not.toContain(PATIENT);
    expect(out).not.toContain('Teeth/preps');
    expect(out).not.toContain(INSTRUCTIONS);
  });

  it('getCaseDetail shows all three when the flag is on', () => {
    const out = getCaseDetail(ctx(true), 'DS-0001');
    expect(out).toContain(PATIENT);
    expect(out).toContain('Teeth/preps: 47, 48');
    expect(out).toContain(INSTRUCTIONS);
  });

  it('searchPatients keeps case numbers useful but hides the names', () => {
    const out = searchPatients(ctx(false), 'sentinel');
    expect(out).toContain('DS-0001');
    expect(out).not.toContain(PATIENT);
    expect(searchPatients(ctx(true), 'sentinel')).toContain(PATIENT);
  });

  it('getPatientCases does not echo the patient name back', () => {
    const out = getPatientCases(ctx(false), PATIENT);
    expect(out).toContain('DS-0001');
    expect(out).not.toContain(PATIENT);
  });
});

describe('the opt-out holds at every tool, not just some', () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ['case_detail', { caseNumber: 'DS-0001' }],
    ['case_search', { query: 'sentinel' }],
    ['patient_search', { query: 'sentinel' }],
    ['patient_cases', { patientName: PATIENT }],
    ['cases_filter', { status: 'ready' }],
    ['dueToday', {}],
    ['overdueCases', {}],
    ['briefing', {}],
    ['global_search', { query: 'sentinel' }],
    ['case_timeline', { caseNumber: 'DS-0001' }],
    ['case_notes_list', { caseNumber: 'DS-0001' }],
    ['case_attachments', { caseNumber: 'DS-0001' }],
    ['qc_state', { caseNumber: 'DS-0001' }],
    ['outstanding', { clinic: 'Mir Dental' }],
    ['invoiceSearch', { query: 'INV-0001' }],
    ['standings', {}],
  ];

  it('no read tool prints the patient name while the opt-in is off', async () => {
    for (const [id, args] of calls) {
      const tool = VOICE_TOOLS.find((t) => t.id === id);
      expect(tool, `tool ${id} is registered`).toBeTruthy();
      const r: any = await tool!.run(ctx(false), args);
      expect(String(r?.text ?? ''), id).not.toContain(PATIENT);
    }
  });

  it('every patient_name/source field interpolated into tool output is gated', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../src/services/voiceTools.ts', import.meta.url)), 'utf8',
    );
    const offenders = src.split('\n').filter((line) =>
      line.includes('`')
      && /patient_name|selected_teeth|c\.instructions/.test(line)
      && !/allowClinicalDetail|clinical\(ctx\)|patientSuffix\(/.test(line));
    expect(offenders).toEqual([]);
  });
});

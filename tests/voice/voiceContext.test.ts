/**
 * J-22: the clinic-context snapshot was built with the whole VoiceToolContext
 * passed as `userPreferences` (so `voice_read_clinical_detail` never arrived)
 * and always for `labs[0]` (the first clinic, not the one the sentence is
 * about). It also printed every patient name once the flag was on.
 */
import { describe, it, expect } from 'vitest';
import { buildClinicContext, formatContextForPrompt } from '../../src/services/voiceContextCache';
import { contextClinicFor } from '../../src/services/voiceAssistant';

const clinic = { id: 'l1', name: 'Mir Dental' } as never;
const other = { id: 'l2', name: 'Iqbal Dental' } as never;

const caseFor = (id: string, patient: string, labId = 'l1'): any => ({
  id, case_number: `DS-${id}`, patient_name: patient, lab_id: labId, status: 'ready',
  delivery_date: new Date().toISOString().slice(0, 10), archived_at: null,
});

const ctx: any = {
  labs: [clinic, other],
  invoices: [],
  advancePayments: [],
  accountAdjustments: [],
  cases: Array.from({ length: 10 }, (_, i) => caseFor(`000${i}`, `Patient ${i}`)),
};

describe('clinic context snapshot', () => {
  it('keeps patient names out when the clinical opt-in is off', () => {
    const snapshot = buildClinicContext(clinic, { ...ctx, allowClinicalDetail: false });
    expect(snapshot.patientNames).toEqual([]);
    expect(snapshot.recentCases.every((c) => c.patientName === undefined)).toBe(true);
    expect(formatContextForPrompt(snapshot)).not.toContain('Patient 0');
  });

  it('includes patient names when the opt-in is on, capped for the prompt', () => {
    const snapshot = buildClinicContext(clinic, { ...ctx, allowClinicalDetail: true });
    expect(snapshot.patientNames).toContain('Patient 0');
    expect(snapshot.patientNames.length).toBeLessThanOrEqual(8);
  });

  it('builds the snapshot for the clinic the sentence names, not just the first', () => {
    expect(contextClinicFor(ctx as never, 'how many cases for Iqbal Dental?')?.id).toBe('l2');
  });

  it('falls back to the first clinic when the sentence names none', () => {
    expect(contextClinicFor(ctx as never, 'how many cases are open?')?.id).toBe('l1');
  });

  it('does not guess a clinic when the sentence is ambiguous', () => {
    expect(contextClinicFor(ctx as never, 'mir or iqbal')).toBeNull();
  });
});

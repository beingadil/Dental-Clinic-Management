import { describe, it, expect } from 'vitest';
import { statementFileName } from '../../src/utils/printFileName';

describe('statementFileName', () => {
  it('names the clinic and the period so a month of prints stays distinguishable', () => {
    expect(statementFileName('Asif Ismail Dental', '2026-11-01', '2026-12-01')).toBe(
      'Statement_Asif_Ismail_Dental_2026-11-01_2026-12-01.pdf',
    );
  });

  it('strips characters a filesystem refuses', () => {
    expect(statementFileName('Mir Dental / Labs.', '2026-11-01', '2026-12-01')).toBe(
      'Statement_Mir_Dental_Labs_2026-11-01_2026-12-01.pdf',
    );
  });

  it('falls back when the clinic or the period is missing', () => {
    expect(statementFileName(null, null, null)).toBe('Statement_Clinic.pdf');
    expect(statementFileName('Clinic', '', '2026-12-01')).toBe(
      'Statement_Clinic_2026-12-01.pdf',
    );
  });
});

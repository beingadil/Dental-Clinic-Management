// @vitest-environment jsdom
/**
 * 08-017 (S3): the job slip printed a fabricated received time and could
 * shift the received day.
 *
 * Two separate lies were on every bag:
 *   · `05:00 PM` was hardcoded next to RECEIVED, whatever the real time was.
 *   · a bare `YYYY-MM-DD` went through `new Date(d)`, which reads it as UTC
 *     midnight. West of UTC that is the previous evening, so a case received
 *     on the 7th printed as the 6th - a wrong queue order on a physical tag.
 *
 * The slip must print a time only when the stored value really carries one,
 * and must always print the operator's calendar day.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { JobSlipCard } from '../../src/components/print/JobSlipCard';
import { DentalCase } from '../../src/types';

afterEach(cleanup);

const baseCase: DentalCase = {
  id: 'c1',
  case_number: 'DS-2001',
  patient_name: 'Ali Raza',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_id: 'ct-1',
  case_type_name: 'Zirconia',
  doctor_name: 'Dr. Test',
  selected_teeth: [11, 12],
  shade: 'A2',
  delivery_date: '2026-12-20',
  received_date: '2026-12-07',
  priority: 'normal',
  price: 100,
  discount: 0,
  final_price: 100,
  instructions: '',
  status: 'received',
  created_at: '2026-12-01 09:00',
  updated_at: '2026-12-01 09:00',
  history: [],
};

/** Run with a real IANA zone, restoring the process zone afterwards. */
const withTimeZone = <T,>(zone: string, run: () => T): T => {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
};

describe('job slip received stamp', () => {
  it('prints no received time when the case carries none', () => {
    render(<JobSlipCard caseData={baseCase} labName="DENTAL SOLUTIONS" />);
    expect(screen.getByText('RECEIVED')).toBeTruthy();
    expect(screen.queryByText('05:00 PM')).toBeNull();
  });

  it('never shifts the received day in a timezone west of UTC', () => {
    withTimeZone('America/New_York', () => {
      render(<JobSlipCard caseData={{ ...baseCase, received_date: '2026-12-07' }} labName="DENTAL SOLUTIONS" />);
      expect(screen.getByText('07-12-2026')).toBeTruthy();
      expect(screen.queryByText('06-12-2026')).toBeNull();
    });
  });

  it('prints a time only when the stored received value really has one', () => {
    render(<JobSlipCard caseData={{ ...baseCase, received_date: '2026-12-07 14:30' }} labName="DENTAL SOLUTIONS" />);
    expect(screen.getByText('07-12-2026')).toBeTruthy();
    expect(screen.getByText('02:30 PM')).toBeTruthy();
    expect(screen.queryByText('05:00 PM')).toBeNull();
  });
});

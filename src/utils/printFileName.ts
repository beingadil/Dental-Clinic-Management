/**
 * File name for a saved statement PDF.
 *
 * The old name was `Invoices-<today>.pdf`: it said nothing about which clinic
 * or which period the statement covers, so a month of prints landed in the
 * Downloads folder as a pile of near-identical files. The clinic and the
 * period are exactly what someone filing or re-sending a statement needs to
 * tell them apart.
 *
 * Every part is reduced to `[A-Za-z0-9]` words joined by `_` - clinic names
 * carry dots, commas and slashes that Windows refuses in a file name.
 */
export function statementFileName(
  clinicName?: string | null,
  from?: string | null,
  to?: string | null,
): string {
  const trim = (value: string) => value.replace(/^_+|_+$/g, '');
  /* Clinic names lose every separator; period values keep `-` so an ISO date
     stays readable (`2026-11-01`, not `2026_11_01`). */
  const cleanWord = (value: string) => trim(value.trim().replace(/[^A-Za-z0-9]+/g, '_'));
  const cleanPeriod = (value: string) => trim(value.trim().replace(/[^0-9A-Za-z-]+/g, '_'));
  const parts = [
    'Statement',
    cleanWord(clinicName || 'Clinic'),
    cleanPeriod(from || ''),
    cleanPeriod(to || ''),
  ].filter(Boolean);
  return `${parts.join('_')}.pdf`;
}

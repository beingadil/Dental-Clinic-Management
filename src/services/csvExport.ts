/**
 * RFC-4180 CSV export (B9 regression): the two previous hand-rolled
 * exporters broke rows on commas (data-URL + encodeURI) and quoted only
 * double-quotes (naive replace). One exporter, one quoting rule:
 * a field is quoted iff it contains a comma, double-quote, newline, or
 * CR; embedded double-quotes are doubled. CRLF row terminators per spec.
 */
import { saveTextFile, type SaveFileResult } from '../lib/saveFile';
export function toCSV(rows: (string | number | null | undefined)[][]): string {
  if (!rows.length) return '';
  // RFC-4180 quoting alone leaves Excel-style CSV injection open: a cell that
  // starts with =, +, -, @ (or a tab/CR hiding the trigger) evaluates as a
  // formula when the file is opened. Lab-internal names are the data here,
  // not an attacker, so the guard is a leading apostrophe, the standard
  // spreadsheet escape.
  const FORMULA_TRIGGER = /^[\t\r ]*[=+\-@]/;
  const quote = (field: string | number | null | undefined): string => {
    const raw = field === null || field === undefined ? '' : String(field);
    // Only TEXT can be a formula. A numeric -500 is a number Excel must keep
    // summing; prefixing it with an apostrophe turned every negative balance
    // into a text cell (and broke the CSV/XLSX agreement).
    const s = typeof field === 'string' && FORMULA_TRIGGER.test(raw) ? `'${raw}` : raw;
    if (/[",\n\r]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  return rows.map((row) => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

/**
 * Save `rows` as `<filename>.csv` (UTF-8 BOM so Excel opens unicode cleanly).
 *
 * Routed through saveTextFile so the installed desktop build actually writes a
 * file: a Blob URL plus a synthetic `<a download>` click is silently ignored by
 * the Tauri shell, which is why CSV export appeared to do nothing there. On web
 * this is still the browser download it always was.
 *
 * Returns the save outcome. This used to be fire-and-forget, so a quota error,
 * an invalid path or a refused write produced no message at all and the
 * operator believed the CSV existed. Callers that ignore the promise are
 * choosing to be silent; the UI ones report `status: 'error'` through the toast.
 */
export function downloadCSV(
  filename: string,
  rows: (string | number | null | undefined)[][],
): Promise<SaveFileResult> {
  return saveCSV(filename, rows);
}

export function saveCSV(
  filename: string,
  rows: (string | number | null | undefined)[][],
): Promise<SaveFileResult> {
  return saveTextFile(filename, '\uFEFF' + toCSV(rows), {
    extension: '.csv',
    mimeType: 'text/csv;charset=utf-8;',
    dialogTitle: 'Export CSV',
  });
}

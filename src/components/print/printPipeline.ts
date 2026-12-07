/**
 * Print pipeline — ONE owner of print-output behavior shared by the batch
 * (BulkPrintModal) and single-slip (CaseJobSlipModal) modals.
 *
 * Owns exactly three things:
 *   1. the isolation class names the print CSS files key on (single source
 *      of truth — a rename here updates the CSS contract the tests assert),
 *   2. collecting all app CSS as text (for standalone files),
 *   3. serializing a print container + that CSS into a standalone HTML
 *      document that reproduces the preview 1:1 when opened or printed.
 *
 * NOT owned here: mode selection (which preview prints), voucher recording,
 * or the window.print() call itself — those stay in the modals that know
 * their own preview state.
 */

import { saveFile } from '../../lib/saveFile';

/** Class on <body> while slip printing/Save-PDF is active — jobSlipPrint.css keys on it. */
export const SLIP_PRINT_BODY_CLASS = 'job-slip-printing-on';
/** Class on the modal root while slip printing/Save-PDF is active. */
export const SLIP_PRINT_ROOT_CLASS = 'job-slip-printing';
/** Container whose outerHTML the batch standalone serializer captures. */
export const PRINT_CONTAINER_SELECTOR = '.space-y-8';

/**
 * Isolation + page CSS for the batch standalone file. Contract with
 * jobSlipPrint.css: visibility-isolation reveals ONLY .job-slip-print-root
 * subtrees (the compact slip cards); lab cards carry no such node, so
 * routing them through this block would print blank paper — the bug class
 * this module documents and the regression tests assert.
 */
export const BATCH_STANDALONE_CSS = `
    body { margin: 0; background: #ffffff; }
    .no-print { display: none !important; }
    @page { size: A4 portrait; margin: 0; }
    body * { visibility: hidden !important; }
    .job-slip-print-root, .job-slip-print-root * { visibility: visible !important; }
    .job-slip-print-root { margin: 0 !important; }
    .job-slip-mode-a4 { transform: none !important; height: auto !important; overflow: visible !important; margin: 0 !important; }
`;

/**
 * Collect all stylesheet text from document.styleSheets. Cross-origin
 * sheets (CORS-protected) throw on cssRules access — skip those; a
 * standalone file never loads them anyway.
 */
export function collectInlineStyles(): string {
  return Array.from(document.styleSheets)
    .map((sheet) => {
      try {
        return Array.from(sheet.cssRules).map((r) => r.cssText).join('\n');
      } catch {
        return ''; // cross-origin sheet — skip
      }
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Assemble a standalone HTML document: all app CSS inlined (styles survive
 * outside the app, unlike relative <link>s that 404) plus `extraCss` as the
 * print-isolation block, with `containerHtml` as the body. `styles` lets
 * tests inject stylesheet text instead of reading document.styleSheets.
 */
export function buildStandaloneHtml(
  containerHtml: string,
  opts?: { title?: string; extraCss?: string; styles?: string },
): string {
  /* Escaped: the title reaches a saved HTML file that opens outside the app's
     CSP. Today's callers pass a case number or a date, but a future caller
     passing a patient name must not be able to inject markup. */
  const title = (opts?.title || 'Print Document')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const styles = opts?.styles ?? collectInlineStyles();
  const extra = opts?.extraCss ? `\n  <style>${opts.extraCss}</style>` : '';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    ${styles}
  </style>${extra}
</head>
<body>
  ${containerHtml}
</body>
</html>`;
}

/**
 * Save a standalone HTML document.
 *
 * Routed through saveTextFile: the previous Blob-URL + `<a download>` click is
 * silently ignored by the Tauri shell (no download handler was ever
 * registered), so "Save & Download" produced nothing on the installed build. On
 * web this is unchanged — a browser download, whose blob URL is held until the
 * document goes away so the download cannot be cancelled mid-flight.
 */
export function downloadStandaloneHtml(html: string, filename: string): void {
  void saveFile(filename, html, {
    extension: '.html',
    mimeType: 'text/html;charset=utf-8',
    dialogTitle: 'Save document',
  });
}

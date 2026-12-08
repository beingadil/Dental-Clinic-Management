/**
 * Save-as-PDF for print surfaces — desktop (Tauri) only.
 *
 * One entry point for every print modal: asks for a destination file via the
 * native save dialog, then asks the Rust side to render the CURRENT document
 * — the open print modal, with the shared `@media print` CSS applied — into
 * it via WebView2's PrintToPdfStream. The saved PDF is what the browser print
 * dialog would have produced.
 *
 * On the web build (vite preview / plain browser) there is no Tauri IPC, so
 * the helper reports `unsupported` and callers keep their print button.
 */
import { isDesktop } from '../db/persistence';
import { withPdfCapture } from '../utils/pdfCapture';
// Static, unlike the dialog below: `@tauri-apps/api/core` is already in the
// entry chunk because window.js re-exports it statically, so the dynamic form
// deferred nothing. The dialog plugin stays lazy — it is a genuine split point.
import { invoke } from '@tauri-apps/api/core';

let dialogApi: typeof import('@tauri-apps/plugin-dialog') | null = null;
let invokeFn: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null;

async function loadTauriApis(): Promise<boolean> {
  if (!isDesktop()) return false;
  if (dialogApi && invokeFn) return true;
  /* No permanent latch on failure: a transient chunk-load failure right after
     an app update used to pin every later export in that session to
     `unsupported`, with no way back short of a restart. */
  try {
    dialogApi = await import('@tauri-apps/plugin-dialog');
    invokeFn = invoke;
    return true;
  } catch {
    dialogApi = null;
    invokeFn = null;
    return false;
  }
}

export type SaveAsPdfResult =
  | { status: 'saved'; path: string }
  | { status: 'cancelled' }
  | { status: 'unsupported' }
  | { status: 'error'; message: string };

const DEFAULT_FILE_NAME = 'document.pdf';

export interface SaveAsPdfOptions {
  /**
   * Page margin in millimetres, matching the `@page { margin }` the print
   * CSS emits. WebView2 lays the page out with its own margin setting, so
   * without this the saved PDF uses ~0.4in while Print uses the CSS box.
   */
  marginMm?: number;
  /** Paper the document was paginated for. Defaults to A4. */
  paper?: 'a4' | 'letter';
}

/**
 * Ask where to save, then print the current document to that file.
 * `suggestedName` should include the .pdf extension.
 */
export async function saveAsPdf(
  suggestedName: string = DEFAULT_FILE_NAME,
  options: SaveAsPdfOptions = {},
): Promise<SaveAsPdfResult> {
  const ok = await loadTauriApis();
  if (!ok || !dialogApi || !invokeFn) return { status: 'unsupported' };

  try {
    const path = await dialogApi.save({
      title: 'Save as PDF',
      defaultPath: suggestedName,
      filters: [{ name: 'PDF document', extensions: ['pdf'] }],
    });
    if (!path) return { status: 'cancelled' };
    const safePath = path.toLowerCase().endsWith('.pdf') ? path : `${path}.pdf`;

    await withPdfCapture(
      () => invokeFn!('save_webview_as_pdf', { path: safePath, marginMm: options.marginMm ?? null, paper: options.paper ?? null }),
      { marginMm: options.marginMm, paper: options.paper },
    );
    return { status: 'saved', path: safePath };
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The Print action's desktop path: render the current document with the same
 * page box as Save PDF, then open it in the system viewer so its print dialog
 * prints that exact box (a PDF carries its own paper size; the browser print
 * dialog only sees the printer's default).
 *
 * @returns the temp PDF path, or null when unsupported/failed - the caller
 *   then falls back to `window.print()`.
 */
export async function printAsPdf(options: SaveAsPdfOptions = {}): Promise<string | null> {
  const ok = await loadTauriApis();
  if (!ok || !invokeFn) return null;
  try {
    const path = await withPdfCapture(
      () => invokeFn!('print_webview_as_pdf', { marginMm: options.marginMm ?? null, paper: options.paper ?? null }),
      { marginMm: options.marginMm, paper: options.paper },
    );
    return typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}

/**
 * Print a PDF built from the document's own data (the Reports approach).
 *
 * Same opening step as `printAsPdf` — the OS viewer's print dialog inherits
 * the PDF's page box — but no WebView2 capture is involved, so the dark app
 * theme cannot paint "black corners" onto the paper. Returns the temp path,
 * or null when the command is unavailable/failed so callers can fall back.
 */
export async function printGeneratedPdf(pdf: string): Promise<string | null> {
  const ok = await loadTauriApis();
  if (!ok || !invokeFn) return null;
  try {
    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i += 1) bytes[i] = pdf.charCodeAt(i) & 0xff;
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    const path = await invokeFn('print_generated_pdf', { bytesB64: btoa(binary) });
    return typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}

/**
 * Show a saved PDF in the OS file manager (selects it on Windows). Best
 * effort: the file may have been moved since it was saved, and failing to
 * reveal it must not turn a successful save into an error.
 */
export async function revealSavedFile(path: string): Promise<void> {
  const ok = await loadTauriApis();
  if (!ok || !invokeFn) return;
  try {
    await invokeFn('reveal_saved_file', { path });
  } catch {
    /* The save succeeded; only the reveal failed. */
  }
}

/** True when the current environment can actually save (desktop build). */
export async function canSaveAsPdf(): Promise<boolean> {
  return loadTauriApis();
}

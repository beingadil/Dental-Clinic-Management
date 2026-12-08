import { useTransientFlag } from '../common/useTransient';
/**
 * "Save PDF" button for print modals — desktop (Tauri) builds only.
 *
 * Renders nothing on the web build. On desktop it opens the native save
 * dialog and renders the current document (the open print modal, with the
 * shared `@media print` CSS applied) into the chosen file — no browser
 * print dialog round-trip.
 */
import { useEffect, useState } from 'react';
import { Check, Download, FolderOpen, Loader2 } from 'lucide-react';
import { canSaveAsPdf, revealSavedFile, saveAsPdf, type SaveAsPdfResult } from '../../lib/saveAsPdf';
import { downloadPdf } from '../../lib/pdf';

interface SavePdfButtonProps {
  /** Destination file name suggestion, e.g. "Invoice_INV-0001.pdf". */
  suggestedName: string;
  /**
   * Build the PDF from the document's own data instead of painting the screen.
   *
   * Reports export this way: a real, white page with selectable text and no
   * application chrome. Surfaces that keep the on-screen renderer omit it and
   * use the WebView2 capture. A builder receives no arguments because it closes
   * over the live state of the surface that renders the button.
   */
  renderPdf?: () => string | Promise<string>;
  disabled?: boolean;
  className?: string;
  /**
   * Page margin in millimetres and paper size, when the surface has print
   * settings. Passing them keeps the saved PDF's page box identical to the
   * `@page` rule the print CSS emits; omitting them keeps WebView2's default
   * margin for documents with their own geometry (job slips, receipts).
   */
  marginMm?: number;
  paper?: 'a4' | 'letter';
}

export function SavePdfButton({
  suggestedName,
  renderPdf,
  disabled = false,
  className = '',
  marginMm,
  paper,
}: SavePdfButtonProps) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, flashDone] = useTransientFlag(4000);
  /* Where the last save landed, so "Saved" can be followed by "Open folder"
     instead of leaving the operator to remember the path they picked. */
  const [savedPath, setSavedPath] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    canSaveAsPdf().then((v) => {
      if (mounted) setAvailable(v);
    });
    return () => {
      mounted = false;
    };
  }, []);

  if (!available) return null;

  const handleClick = async () => {
    if (busy) return;
    setBusy(true);

    /* Belt and braces with the Rust-side timeout.
     *
     * The button used to set `busy` and then simply await the command. If that
     * promise never settled — the UI thread deadlock described in
     * pdf_save.rs, where the capture could not be scheduled — `busy` stayed
     * true for good and the button spun forever with no way back. The operator
     * saw "Saving." for the full 30s and then a dead control, with no message.
     *
     * Racing the command against a local timer means the control ALWAYS returns
     * to its resting state, and every outcome that is not a success says so.
     * The Rust timeout is 30s; this one is longer so the Rust error wins when
     * there is one to report.
     */
    const LOCAL_TIMEOUT_MS = 45_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
    }, LOCAL_TIMEOUT_MS);

    let result: SaveAsPdfResult;
    try {
      if (renderPdf) {
        /* The Reports path: build the bytes, then write them to the file the
           operator picked. No WebView2 paint, no screenshot of the app, so
           there is no dark mat in the corners of the saved sheet. */
        const outcome = await downloadPdf(suggestedName, await renderPdf(), 'PDF document');
        result = outcome.status === 'saved'
          ? { status: 'saved', path: outcome.path }
          : outcome.status === 'cancelled'
          ? { status: 'cancelled' }
          : outcome.status === 'unsupported'
          ? { status: 'unsupported' }
          : { status: 'error', message: outcome.message };
      } else {
        result = await saveAsPdf(suggestedName, { marginMm, paper });
      }
    } catch (err) {
      result = { status: 'error', message: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }

    setBusy(false);

    if (timedOut) {
      alert(
        'Saving the PDF did not finish in time and was stopped.\n\n' +
          'Close any open print dialog and try again.'
      );
      return;
    }
    if (result.status === 'saved') {
      setSavedPath(result.path);
      flashDone();
    } else if (result.status === 'cancelled') {
      // The operator closed the save dialog. Not an error, and saying so would
      // train them to ignore the dialog.
      return;
    } else if (result.status === 'unsupported') {
      alert('Saving as PDF is only available in the desktop app. Use Print instead.');
    } else {
      alert(`Could not save PDF: ${result.message}`);
    }
  };

  const base =
    className ||
    'px-3.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold text-xs rounded-lg transition-colors flex items-center gap-1.5 shadow-xs cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <>
      <button type="button" onClick={handleClick} disabled={disabled || busy} className={base}
        title="Save this document as a PDF file">
        {busy ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : done ? (
          <Check className="w-4 h-4 text-ink-success" />
        ) : (
          <Download className="w-4 h-4" />
        )}
        <span>{busy ? 'Saving…' : done ? 'Saved' : 'Save PDF'}</span>
      </button>
      {done && savedPath && (
        <button
          type="button"
          onClick={() => void revealSavedFile(savedPath)}
          className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold text-xs transition-colors flex items-center gap-1.5 shadow-xs cursor-pointer"
          title="Show the saved file in its folder"
        >
          <FolderOpen className="w-4 h-4" />
          <span>Open folder</span>
        </button>
      )}
    </>
  );
}

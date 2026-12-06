/**
 * Print the CURRENT document.
 *
 * Two paths, one entry point:
 *
 * 1. Desktop, when the caller knows the page box (`marginMm`): render the
 *    document to a temporary PDF through WebView2 with the SAME paper size
 *    and margins Save PDF uses, then open it in the system viewer. The print
 *    dialog of a PDF inherits the PDF's own page box, so what prints is what
 *    the preview drew. `window.print()` cannot promise that: its paper comes
 *    from the selected printer (often Letter), and CSS `@page` can only
 *    request a size.
 * 2. Everything else (web build, job slips, receipts with their own
 *    geometry): the browser print dialog.
 *
 * Why the dialog path waits instead of calling `window.print()` directly:
 *
 * A print modal renders its sheets into the DOM when the operator clicks, and
 * `window.print()` asks the browser to snapshot the document as it is at that
 * instant. React has not necessarily flushed the new nodes yet, so the dialog
 * can open on the PREVIOUS frame — an empty sheet, or the old contents.
 *
 * The usual workaround was `setTimeout(() => window.print(), 100)`. A fixed
 * timer is a guess: it is too short on a slow machine and the dialog still
 * opens early, and too long on a fast one for no reason. It also fires even if
 * the component unmounted in the meantime.
 *
 * Waiting for the loaded fonts and two animation frames instead waits for
 * everything the snapshot depends on: the fonts that decide row heights, the
 * layout this turn committed, and the paint after it. It costs nothing when
 * the page is already idle.
 */
import { printAsPdf } from '../lib/saveAsPdf';

/** Frames to wait: one to commit layout, one to paint after it. */
const FRAMES_BEFORE_PRINT = 2;

export interface PrintOptions {
  /**
   * Page margin in millimetres, matching the `@page { margin }` the print CSS
   * emits. Supplying it opts the desktop build into the exact-page-box PDF
   * path; leaving it out keeps the plain print dialog (job slips, receipts).
   */
  marginMm?: number;
  /** Paper the document was paginated for. Defaults to A4. */
  paper?: 'a4' | 'letter';
}

/** Resolve once the document's fonts are loaded (or immediately if none). */
async function waitForFonts(): Promise<void> {
  try {
    await document.fonts?.ready;
  } catch {
    /* A font that fails must not block printing - the fallback font prints. */
  }
}

/**
 * Print the current document.
 *
 * @returns true when a print action was taken (PDF opened or dialog
 *   requested), false when the page was torn down or the action failed before
 *   it could be.
 */
export async function printCurrentDocument(options?: PrintOptions): Promise<boolean> {
  await waitForFonts();

  if (options?.marginMm !== undefined) {
    const path = await printAsPdf(options);
    if (path) return true;
  }

  return new Promise((resolve) => {
    let framesLeft = FRAMES_BEFORE_PRINT;

    const step = () => {
      if (typeof window === 'undefined' || !document.body) {
        resolve(false);
        return;
      }
      if (framesLeft > 0) {
        framesLeft -= 1;
        window.requestAnimationFrame(step);
        return;
      }
      window.print();
      resolve(true);
    };

    window.requestAnimationFrame(step);
  });
}

/**
 * Paper mode for the native PDF capture.
 *
 * WebView2's PrintToPdfStream paints the page as it is on screen. Print-only
 * layout therefore has to be put on the screen for the capture's duration -
 * otherwise the saved file carries the app chrome and, in the dark theme, the
 * dark mat around the sheet ("big black corners" around the paper).
 *
 * Rather than restating the print layout here (two copies drift), the REAL
 * `@media print` rules are lifted out of the loaded stylesheets and appended
 * as plain rules. `@page` is skipped: it describes the paper sheet and cannot
 * apply on screen; the page box comes from the native print settings.
 *
 * `withPdfCapture` scopes it: the rules and the body class exist only while the
 * capture command is awaited, and are removed in `finally`.
 */

export const PDF_CAPTURE_BODY_CLASS = 'pdf-capture-on';

const CAPTURE_STYLE_ID = 'pdf-capture-print-rules';

/** CSSOM type of a media rule (CSSMediaRule). */
const MEDIA_RULE = 4;
/** CSSOM type of a page rule (@page); it only exists on paper. */
const PAGE_RULE = 6;

/** Wait for `count` paints so the lifted layout is committed before capture. */
function paintFrames(count: number): Promise<void> {
  const frame = () =>
    new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame !== 'function') {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      requestAnimationFrame(finish);
      setTimeout(finish, 50);
    });
  const chain = async () => {
    for (let i = 0; i < count; i += 1) await frame();
  };
  return chain();
}

/** Lift the real print rules onto the screen. Returns a restore function. */
export function liftPrintRulesForCapture(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {};
  document.getElementById(CAPTURE_STYLE_ID)?.remove();

  const lifted: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // cross-origin sheet: unreadable
    }
    for (const rule of Array.from(rules)) {
      if (rule.type !== MEDIA_RULE) continue;
      const media = (rule as CSSMediaRule).media;
      if (!media || !/\bprint\b/i.test(media.mediaText)) continue;
      for (const inner of Array.from((rule as CSSMediaRule).cssRules)) {
        if (inner.type === PAGE_RULE) continue;
        lifted.push(inner.cssText);
      }
    }
  }

  const style = document.createElement('style');
  style.id = CAPTURE_STYLE_ID;
  style.textContent = lifted.join('\n');
  document.head.appendChild(style);
  return () => style.remove();
}

/**
 * Whiten every element from the print root up to <html>.
 *
 * The lifted print rules handle the document as a whole, but a theme can paint
 * dark on ANY ancestor (the app frame, a glass card, the main column). Those
 * ancestors are exactly what WebView2's PrintToPdfStream captures around the
 * sheet, so they are pinned white with inline styles for the capture's
 * duration. The sheet's own contents are never touched.
 */
function whitenPrintAncestors(): () => void {
  const root =
    document.querySelector('.print-area') ||
    document.querySelector('.print-flow') ||
    document.querySelector('.print-page') ||
    document.body;
  const chain: HTMLElement[] = [];
  let el: HTMLElement | null = root instanceof HTMLElement ? root : null;
  while (el) {
    chain.push(el);
    el = el.parentElement;
  }

  const white = [
    /* Chromium's automatic dark canvas (#121212) is painted when the document
       still asks for a dark colour scheme. Force LIGHT for the capture. */
    ['color-scheme', 'light'],
    ['background-color', '#ffffff'],
    ['background-image', 'none'],
    ['box-shadow', 'none'],
    ['border-color', 'transparent'],
  ] as const;
  type Restore = { el: HTMLElement; name: string; value: string; priority: string };
  const restores: Restore[] = [];
  for (const element of chain) {
    for (const [name, value] of white) {
      restores.push({
        el: element,
        name,
        value: element.style.getPropertyValue(name),
        priority: element.style.getPropertyPriority(name),
      });
      element.style.setProperty(name, value, 'important');
    }
  }
  return () => {
    for (const r of restores) {
      if (r.value) r.el.style.setProperty(r.name, r.value, r.priority);
      else r.el.style.removeProperty(r.name);
    }
  };
}

export interface PdfCaptureOptions {
  /** Page margin in millimetres, mirroring the native print settings. */
  marginMm?: number;
  paper?: 'a4' | 'letter';
}

/**
 * Run `capture` with the paper layout applied to the screen.
 *
 * `capture` must be the native render command: the layout stays applied until
 * it resolves, because the webview is painted while the command runs.
 */
export async function withPdfCapture<T>(
  capture: () => Promise<T>,
  options: PdfCaptureOptions = {},
): Promise<T> {
  if (typeof document === 'undefined' || !document.body) return capture();

  const restoreRules = liftPrintRulesForCapture();
  const restoreWhiten = whitenPrintAncestors();
  const root = document.documentElement;
  const previousMargin = root.style.getPropertyValue('--capture-page-margin');
  const previousPaper = root.style.getPropertyValue('--capture-paper-w');
  if (options.marginMm !== undefined) {
    root.style.setProperty('--capture-page-margin', `${Math.round((options.marginMm * 96) / 25.4)}px`);
  }
  if (options.paper) {
    root.style.setProperty('--capture-paper-w', options.paper === 'letter' ? '816px' : '794px');
  }
  document.body.classList.add(PDF_CAPTURE_BODY_CLASS);
  try {
    // One paint to commit the lifted layout, one to paint it.
    await paintFrames(2);
    return await capture();
  } finally {
    document.body.classList.remove(PDF_CAPTURE_BODY_CLASS);
    restoreWhiten();
    restoreRules();
    if (previousMargin) root.style.setProperty('--capture-page-margin', previousMargin);
    else root.style.removeProperty('--capture-page-margin');
    if (previousPaper) root.style.setProperty('--capture-paper-w', previousPaper);
    else root.style.removeProperty('--capture-paper-w');
  }
}

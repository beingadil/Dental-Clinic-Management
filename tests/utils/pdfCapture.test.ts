// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import {
  PDF_CAPTURE_BODY_CLASS,
  liftPrintRulesForCapture,
  withPdfCapture,
} from '../../src/utils/pdfCapture';

/**
 * The native PDF capture paints the page as displayed, so print layout is
 * lifted onto the screen for the duration of the capture. The contract:
 *  - the REAL @media print rules reach the screen (not a second copy),
 *  - the marker class is present only while the capture runs,
 *  - everything is restored afterwards, on success and on failure.
 */
afterEach(() => {
  document.getElementById('pdf-capture-print-rules')?.remove();
  document.body.classList.remove(PDF_CAPTURE_BODY_CLASS);
  document.getElementById('probe-style')?.remove();
  document.getElementById('probe')?.remove();
  document.documentElement.style.removeProperty('--capture-page-margin');
  document.documentElement.style.removeProperty('--capture-paper-w');
});

const installProbe = () => {
  const style = document.createElement('style');
  style.id = 'probe-style';
  style.textContent =
    '@media print { .probe { color: rgb(1, 2, 3); } }' +
    ' @media screen { .probe { color: rgb(9, 9, 9); } }';
  document.head.appendChild(style);
  const probe = document.createElement('div');
  probe.id = 'probe';
  probe.className = 'probe';
  document.body.appendChild(probe);
  return probe;
};

describe('withPdfCapture', () => {
  it('applies the real print rules while the capture runs, then restores them', async () => {
    const probe = installProbe();
    const seen = await withPdfCapture(async () => ({
      color: getComputedStyle(probe).color,
      marked: document.body.classList.contains(PDF_CAPTURE_BODY_CLASS),
      lifted: document.getElementById('pdf-capture-print-rules')?.textContent ?? '',
    }));
    expect(seen.marked).toBe(true);
    expect(seen.lifted).toContain('.probe');
    expect(seen.color).toBe('rgb(1, 2, 3)');

    expect(document.body.classList.contains(PDF_CAPTURE_BODY_CLASS)).toBe(false);
    expect(document.getElementById('pdf-capture-print-rules')).toBeNull();
    expect(getComputedStyle(probe).color).toBe('rgb(9, 9, 9)');
  });

  it('carries the page box into the capture and restores the previous values', async () => {
    const root = document.documentElement;
    root.style.setProperty('--capture-page-margin', '1px');
    const during = await withPdfCapture(async () => ({
      margin: root.style.getPropertyValue('--capture-page-margin'),
      paper: root.style.getPropertyValue('--capture-paper-w'),
    }), { marginMm: 12, paper: 'letter' });
    expect(during.margin).toBe('45px'); // 12mm at 96dpi
    expect(during.paper).toBe('816px');
    expect(root.style.getPropertyValue('--capture-page-margin')).toBe('1px');
    expect(root.style.getPropertyValue('--capture-paper-w')).toBe('');
  });

  it('restores the screen even when the capture fails', async () => {
    installProbe();
    await expect(withPdfCapture(async () => { throw new Error('capture failed'); })).rejects.toThrow(
      'capture failed',
    );
    expect(document.body.classList.contains(PDF_CAPTURE_BODY_CLASS)).toBe(false);
    expect(document.getElementById('pdf-capture-print-rules')).toBeNull();
  });

  it('a manual lift restores itself too', () => {
    const probe = installProbe();
    const restore = liftPrintRulesForCapture();
    expect(getComputedStyle(probe).color).toBe('rgb(1, 2, 3)');
    restore();
    expect(getComputedStyle(probe).color).toBe('rgb(9, 9, 9)');
  });
});

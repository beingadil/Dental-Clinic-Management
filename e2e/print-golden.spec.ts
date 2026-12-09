import { test, expect } from '@playwright/test';
import { inflateSync } from 'node:zlib';

/**
 * Golden print geometry, one test per document kind.
 *
 * For each kind the same invariant: the number of sheet elements the print
 * DOM renders equals the number of pages Chromium produces from it, and the
 * paper is the size the document declares. A mismatch here is the
 * blank-page / extra-sheet / wrong-paper class of bug caught before it
 * reaches a clinic.
 *
 * The desktop Save PDF path uses WebView2, the same Chromium print engine, so
 * this is the closest automated stand-in for it. The fixture
 * (e2e/fixtures/printGolden.tsx) renders the real components, never a copy.
 */

type Kind = 'statement' | 'invoice' | 'receipt' | 'job_slip';

interface GoldenCase {
  kind: Kind;
  /** The element that is exactly one printed sheet. */
  sheetSelector: string;
  /** Expected paper in points: A4, or 100 x 95 mm for the compact job slip. */
  paper: [number, number];
  /** The statement is the only kind with a paginator to cross-check. */
  multiSheet?: boolean;
}

const CASES: GoldenCase[] = [
  { kind: 'statement', sheetSelector: '.print-doc-page', paper: [595.28, 841.89], multiSheet: true },
  { kind: 'invoice', sheetSelector: '.print-doc-page', paper: [595.28, 841.89] },
  { kind: 'receipt', sheetSelector: '.print-doc-page', paper: [595.28, 841.89] },
  // 100 x 95 mm = 283.46 x 269.29 pt, from the named `job-slip-single` page.
  { kind: 'job_slip', sheetSelector: '.job-slip-print-root', paper: [283.46, 269.29] },
];

for (const c of CASES) {
  test(`${c.kind}: sheets, paginator and PDF pages agree on the declared paper`, async ({
    page,
  }) => {
    await page.goto(`/e2e/fixtures/print-golden.html?kind=${c.kind}`);

    const sheets = page.locator(c.sheetSelector);
    await expect(sheets.first()).toBeVisible();
    const sheetCount = await sheets.count();

    if (c.multiSheet) {
      // A one-sheet batch would satisfy the equality below trivially.
      expect(sheetCount).toBeGreaterThan(1);
      const paginatorPages = await page.evaluate(
        () => (window as unknown as { __goldenPaginatorPages?: number }).__goldenPaginatorPages,
      );
      expect(paginatorPages).toBe(sheetCount);
    }

    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const text = pdf.toString('latin1');

    const pdfPages = Array.from(text.matchAll(/\/Type\s*\/Page(?!s)/g)).length;
    expect(pdfPages).toBe(sheetCount);

    const box = text.match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
    expect(box).not.toBeNull();
    expect(Math.abs(Number(box![1]) - c.paper[0])).toBeLessThan(2);
    expect(Math.abs(Number(box![2]) - c.paper[1])).toBeLessThan(2);
  });
}

test('a dark application theme never paints the #121212 canvas on paper', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/print-golden.html?kind=statement');
  /* The application sets this inline when the operator uses the dark theme.
     Chromium paints a #121212 (0.0706) canvas behind a dark-scheme document,
     which is the "big black corners" around an otherwise white sheet. */
  await page.evaluate(() => {
    document.documentElement.style.colorScheme = 'dark';
  });

  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  const text = pdf.toString('latin1');
  let darkCanvas = false;
  let at = 0;
  while (true) {
    const start = text.indexOf('stream\n', at);
    if (start < 0) break;
    const end = text.indexOf('\nendstream', start);
    if (end < 0) break;
    try {
      const content = inflateSync(pdf.subarray(start + 7, end)).toString('latin1');
      if (/0\.070[56]\d*\s+0\.070[56]\d*\s+0\.070[56]\d*\s+rg/.test(content)) {
        darkCanvas = true;
      }
    } catch {
      // Not a Flate stream - nothing to inspect.
    }
    at = end + 10;
  }
  expect(darkCanvas).toBe(false);
});

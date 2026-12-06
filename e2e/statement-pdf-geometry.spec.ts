import { test, expect } from '@playwright/test';

/**
 * Golden test for statement print geometry.
 *
 * The same batch has to come out as the same number of pages from all three
 * consumers of the statement component:
 *
 *   paginator (statementPagination)  ==  preview sheets (.print-doc-page)
 *                                    ==  PDF pages (Chromium, print media)
 *
 * The desktop Save PDF path uses WebView2, which is the same Chromium print
 * engine, so a mismatch here is the blank-page / extra-sheet class of bug
 * before it reaches a clinic. The PDF is produced by the browser from the
 * REAL fixture DOM (e2e/fixtures/statementGolden.tsx), not from a mock.
 */
test('paginator, preview and PDF agree on the statement page count', async ({ page }) => {
  await page.goto('/e2e/fixtures/statement.html');

  const sheets = page.locator('.print-doc-page');
  await expect(sheets.first()).toBeVisible();
  const sheetCount = await sheets.count();

  // A one-sheet batch would satisfy every equality below trivially.
  expect(sheetCount).toBeGreaterThan(1);

  const paginatorPages = await page.evaluate(
    () => (window as unknown as { __goldenPaginatorPages?: number }).__goldenPaginatorPages,
  );
  expect(paginatorPages).toBe(sheetCount);

  // Same document, print media, A4 from the @page rule PrintDocument emits.
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  const text = pdf.toString('latin1');

  const pdfPages = Array.from(text.matchAll(/\/Type\s*\/Page(?!s)/g)).length;
  expect(pdfPages).toBe(sheetCount);

  // The paper itself: A4 is 210x297mm = 595.28x841.89pt, not Letter
  // (612x792). A Letter page here is exactly the blank-page bug.
  const box = text.match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
  expect(box).not.toBeNull();
  const [width, height] = [Number(box![1]), Number(box![2])];
  expect(Math.abs(width - 595.28)).toBeLessThan(2);
  expect(Math.abs(height - 841.89)).toBeLessThan(2);
});

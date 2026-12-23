import { describe, it, expect } from 'vitest';
import {
  assemblePdf,
  buildLedgerPdf,
  formatNarrationLines,
  hasUnencodableText,
  wrapText,
  GEOS,
} from '../../src/lib/pdf';

/**
 * 08-011 / ADV-13, ADV-06, ADV-11: the PDF writer's text path.
 *
 * These are the three ways a document can look complete while a reader is
 * missing text:
 *  - a wrapped fact keeps only its LAST line (08-011/ADV-13),
 *  - a non-WinAnsi name silently prints as `?` (ADV-06),
 *  - a row taller than a page is drawn off the page and clipped (ADV-11).
 * Each test reads the content stream back, not just the file envelope.
 */

const META = {
  labName: 'Dental Lab',
  clinicLabel: 'Rahat Dental',
  periodLabel: '2026-10-20 → 2026-10-20',
  openingBalance: 0,
  totalDebits: 0,
  totalCredits: 0,
  closingBalance: 0,
  transactionCount: 1,
  generatedOn: '2026-10-20',
};

const entry = (over: Record<string, unknown> = {}) => ({
  date: '2026-10-20',
  clinic: 'Rahat',
  caseNumber: 'DS-1',
  typeLabel: 'Invoice',
  narration: 'Payment received',
  debit: 0,
  credit: 100,
  closing: 100,
  ...over,
});

/** Text-showing operators in stream order, with their baseline and decoded text. */
function textOps(pdf: string): { x: number; y: number; text: string }[] {
  const out: { x: number; y: number; text: string }[] = [];
  const re = /BT [^\n]*?1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \(((?:[^()\\]|\\.)*)\) Tj ET/g;
  for (const m of pdf.matchAll(re)) {
    const text = m[3]
      .replace(/\\([()\\])/g, '$1')
      .replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    out.push({ x: Number(m[1]), y: Number(m[2]), text });
  }
  return out;
}

describe('08-011 / ADV-13 · a wrapped narration never drops its earlier lines', () => {
  it('keeps every wrapped chunk of an over-long fact, in order', () => {
    const fact = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const maxW = 180;
    const size = 7;

    const lines = formatNarrationLines(`Heading • ${fact}`, maxW, size);

    // The heading, then every line the fact wraps to - not just the last one.
    expect(lines).toEqual(['Heading', ...wrapText(fact, maxW, size)]);
    expect(lines.length).toBeGreaterThan(2);
  });
});

describe('ADV-06 · unencodable text is detected and marked, not silently lost', () => {
  it('detects text the WinAnsi writer cannot represent', () => {
    expect(hasUnencodableText('عبد الرحیم')).toBe(true);
    expect(hasUnencodableText('ڈاکٹر احمد')).toBe(true);
    // Latin-1 plus the punctuation the writer maps are all encodable.
    expect(hasUnencodableText('José Álvarez')).toBe(false);
    expect(hasUnencodableText('Rahat — Dental “Centre” €')).toBe(false);
    expect(hasUnencodableText('PKR 15,000 · 2026-10-20')).toBe(false);
  });

  it('flags the loss on the page instead of printing a silent ? run', () => {
    const { pdf } = assemblePdf([
      {
        ops: [{ kind: 'text', x: 40, y: 700, size: 10, text: 'عبد الرحیم' }],
        geo: GEOS['a4-portrait'],
      },
    ]);
    // No Unicode font is embedded, so the name itself is still `?` - but the
    // document now says so, and a reader can no longer mistake it for the name.
    expect(pdf).toMatch(/\(\?+ \?+\)/);
    expect(pdf).toContain('characters could not be printed');
  });
});

describe('ADV-11 · a row taller than a page is paginated, not clipped', () => {
  it('splits the oversized row across pages and never draws below the content bottom', () => {
    const facts = Array.from({ length: 900 }, (_, i) => `F${String(i).padStart(4, '0')}`).join(' ');
    const { pdf, pageCount } = buildLedgerPdf([entry({ narration: `Long • ${facts}` })], META);

    // One page would mean the row was packed past the footer and clipped.
    expect(pageCount).toBeGreaterThan(1);

    const ops = textOps(pdf);
    const narration = ops.filter((o) => /F\d{4}/.test(o.text));
    expect(narration.length).toBeGreaterThan(0);
    // CONTENT_BOTTOM of a4-portrait is 70; nothing from the row may sit below it.
    for (const op of narration) expect(op.y).toBeGreaterThanOrEqual(70);

    // Every part survives, in source order, across the page break.
    const joined = ops.map((o) => o.text).join(' ');
    let at = -1;
    for (let i = 0; i < 900; i += 10) {
      const idx = joined.indexOf(`F${String(i).padStart(4, '0')}`, at + 1);
      expect(idx).toBeGreaterThan(at);
      at = idx;
    }
  });
});

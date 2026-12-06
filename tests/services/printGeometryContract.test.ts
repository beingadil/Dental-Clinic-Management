import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  PRINT_SLACK_PX,
  PRINT_MARGIN_MM,
} from '../../src/services/statementPagination';

/**
 * Contract between the print CSS and the paginator.
 *
 * Both files describe the same paper box, but they are written in different
 * languages (CSS and TypeScript) and only comments say they must agree - a
 * comment cannot fail. These assertions are the missing failure: change the
 * sheet height in printStyles.css without changing PRINT_SLACK_PX (or the
 * default margin without changing PRINT_MARGIN_MM) and this goes red.
 */

const css = readFileSync(
  new URL('../../src/components/print/printStyles.css', import.meta.url),
  'utf8',
);

describe('print geometry contract (CSS <-> statementPagination)', () => {
  it('keeps the printed sheet 7px shorter than the paper, matching PRINT_SLACK_PX', () => {
    const height = css.match(
      /height:\s*calc\(var\(--sheet-h\)\s*-\s*2\s*\*\s*var\(--page-margin\)\s*-\s*(\d+)px\)/,
    );
    expect(height).not.toBeNull();
    expect(Number(height![1])).toBe(PRINT_SLACK_PX);
  });

  it('keeps the fallback @page margin equal to the normal print margin', () => {
    const page = css.match(/@page\s*\{\s*margin:\s*(\d+)mm/);
    expect(page).not.toBeNull();
    expect(Number(page![1])).toBe(PRINT_MARGIN_MM.normal);
  });
});

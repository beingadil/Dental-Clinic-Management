import { describe, it, expect, afterEach } from 'vitest';
import { formatPrintMoney } from '../../src/components/print/printRenderer';

/**
 * 08-010: printed money used the runtime locale (`toLocaleString()` with no
 * locale) while the screen and the PDF pin en-US. On a de-DE Windows install
 * the printed invoice said `PKR 15.000` - a 1000x misread of the amount the
 * clinic pays from. The formatter must not depend on where the app runs.
 */

const original = Number.prototype.toLocaleString;

/** Pretend the process runs under a locale that groups with dots. */
function runAsGermanLocale() {
  Number.prototype.toLocaleString = function (
    this: number,
    locales?: string | string[],
    options?: Intl.NumberFormatOptions,
  ): string {
    return original.call(this, locales ?? 'de-DE', options);
  } as typeof Number.prototype.toLocaleString;
}

afterEach(() => {
  Number.prototype.toLocaleString = original;
});

describe('printed money (08-010)', () => {
  it('formats exactly like the screen when the runtime locale is de-DE', () => {
    runAsGermanLocale();

    expect(formatPrintMoney(15000)).toBe('PKR 15,000');
    expect(formatPrintMoney(1234.5)).toBe('PKR 1,234.50');
    expect(formatPrintMoney(0)).toBe('PKR 0');
  });

  it('keeps the paisa precision the PDF prints', () => {
    expect(formatPrintMoney(1000000.25)).toBe('PKR 1,000,000.25');
    expect(formatPrintMoney(1000000)).toBe('PKR 1,000,000');
  });
});

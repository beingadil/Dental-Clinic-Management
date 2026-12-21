import { describe, it, expect } from 'vitest';
import { slipBandFor, guessCategory } from '../../src/lib/slipBanding';

/**
 * Slip banding contract: every case-type category maps to a distinct band
 * (color + grayscale-distinguishable luminance), unknown/missing categories
 * fall back to neutral, and the name guesser covers the catalog vocabulary.
 */

describe('slipBandFor', () => {
  it('maps all five categories to distinct backgrounds', () => {
    const cats = ['crown_bridge', 'implant', 'denture', 'orthodontic', 'veneers'];
    const bg = new Set(cats.map((c) => slipBandFor(c).background));
    expect(bg.size).toBe(5);
  });

  it('falls back to a neutral band for unknown and missing categories', () => {
    expect(slipBandFor(null).label).toBe('JOB');
    expect(slipBandFor(undefined).label).toBe('JOB');
    expect(slipBandFor('mystery').label).toBe('JOB');
  });

  it('never returns a prototype member for a hostile category key (08-020)', () => {
    // `'toString' in PALETTE` is true, and PALETTE.toString is a function: the
    // old lookup returned it as if it were a band, so background/label were
    // undefined. A DB- or user-provided category string can be any key.
    for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const band = slipBandFor(key);
      expect(band.label, key).toBe('JOB');
      expect(typeof band.background, key).toBe('string');
      expect(typeof band.text, key).toBe('string');
    }
  });
});

describe('guessCategory', () => {
  it('recognizes the real catalog names', () => {
    expect(guessCategory('Zirconia Crown')).toBe('crown_bridge');
    expect(guessCategory('Zirconia Bridge (3-Unit)')).toBe('crown_bridge');
    expect(guessCategory('Acrylic Denture (Complete)')).toBe('denture');
    expect(guessCategory('Implant Crown')).toBe('implant');
    expect(guessCategory('Veneer E-max')).toBe('veneers');
    expect(guessCategory('Orthodontic Aligner')).toBe('orthodontic');
  });

  it('is case-insensitive and rejects empty names', () => {
    expect(guessCategory('ZIRCONIA CROWN')).toBe('crown_bridge');
    expect(guessCategory('')).toBeNull();
    expect(guessCategory(null)).toBeNull();
  });
});

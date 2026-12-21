/**
 * `unit_basis` is operator-entered free text, so pricing cannot switch on it
 * directly. These pin the one normalisation (text → closed enum) and the unit
 * count each basis produces. An absent or unrecognised basis must keep the
 * historic per-tooth behaviour: that is what every catalogue row written
 * before the field existed relied on.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveBillingBasis,
  billingUnitsForCase,
} from '../../src/utils/catalogToothRequirement';

describe('resolveBillingBasis', () => {
  it('maps each known catalogue phrase to its basis', () => {
    expect(resolveBillingBasis({ unit_basis: 'per unit' })).toBe('per_tooth');
    expect(resolveBillingBasis({ unit_basis: 'per arch (complete set = 2× base price)' })).toBe('per_arch');
    expect(resolveBillingBasis({ unit_basis: 'per 3-unit span' })).toBe('per_span');
    expect(resolveBillingBasis({ unit_basis: 'per implant restoration' })).toBe('per_implant');
    expect(resolveBillingBasis({ unit_basis: 'per tray stage (billed per stage)' })).toBe('per_stage');
  });

  it('defaults an absent, empty or unrecognised basis to per tooth', () => {
    expect(resolveBillingBasis(null)).toBe('per_tooth');
    expect(resolveBillingBasis({})).toBe('per_tooth');
    expect(resolveBillingBasis({ unit_basis: '' })).toBe('per_tooth');
    expect(resolveBillingBasis({ unit_basis: 'per quadrant (mystery)' })).toBe('per_tooth');
  });
});

describe('billingUnitsForCase', () => {
  it('counts teeth for per-tooth and per-implant work', () => {
    expect(billingUnitsForCase({ unit_basis: 'per unit', selected_teeth: [11, 21, 26] })).toBe(3);
    expect(billingUnitsForCase({ unit_basis: 'per implant restoration', selected_teeth: [36, 46] })).toBe(2);
  });

  it('floors an empty chart at one unit', () => {
    expect(billingUnitsForCase({ unit_basis: 'per unit', selected_teeth: [] })).toBe(1);
    expect(billingUnitsForCase({ unit_basis: 'per arch', selected_teeth: [] })).toBe(1);
    expect(billingUnitsForCase({ unit_basis: 'per 3-unit span', selected_teeth: [] })).toBe(1);
    expect(billingUnitsForCase(null)).toBe(1);
  });

  it('counts arches, not teeth, for per-arch work', () => {
    expect(billingUnitsForCase({ unit_basis: 'per arch', selected_teeth: [11, 21, 26] })).toBe(1);
    expect(billingUnitsForCase({ unit_basis: 'per arch', selected_teeth: [11, 31] })).toBe(2);
    // Never more than the two arches a complete set can have.
    expect(billingUnitsForCase({ unit_basis: 'per arch', selected_teeth: [11, 21, 31, 41] })).toBe(2);
  });

  it('groups teeth into spans of the size the basis names', () => {
    expect(billingUnitsForCase({ unit_basis: 'per 3-unit span', selected_teeth: [11, 12, 13] })).toBe(1);
    expect(billingUnitsForCase({ unit_basis: 'per 3-unit span', selected_teeth: [11, 12, 13, 14] })).toBe(2);
    expect(billingUnitsForCase({ unit_basis: 'per 2-unit span', selected_teeth: [11, 12, 13] })).toBe(2);
  });

  it('bills one base unit for per-case and per-stage work', () => {
    // Stages are counted by the aligner panel, not from teeth.
    expect(billingUnitsForCase({ unit_basis: 'per case', selected_teeth: [11, 21] })).toBe(1);
    expect(billingUnitsForCase({ unit_basis: 'per tray stage', selected_teeth: [11, 21] })).toBe(1);
  });
});

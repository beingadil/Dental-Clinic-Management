import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { categoryRepo, caseTypesRepo } from '../../src/db/repos';

/**
 * SCH-02 - `deleteWithCascade` deleted the products first and only then asked
 * `hardDelete` whether the category may go. On the last remaining category the
 * answer is always no, so the operator saw "cannot delete the last category"
 * while every product in it - prices, specs - was already gone.
 *
 * The refusal must be decided BEFORE anything is destroyed.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

/** Reduce the catalog to exactly one category, empty of products. */
function leaveOnlyLastCategory() {
  engine.run('DELETE FROM case_types');
  const all = categoryRepo.all();
  for (const c of all.slice(1)) {
    const res = categoryRepo.delete(c.id);
    expect(res.ok, `setup could not delete ${c.id}: ${res.reason}`).toBe(true);
  }
  expect(categoryRepo.all()).toHaveLength(1);
  return categoryRepo.all()[0];
}

describe('SCH-02 refused last-category cascade is non-destructive', () => {
  it('leaves every product intact when the cascade is refused', () => {
    const last = leaveOnlyLastCategory();
    caseTypesRepo.insert({ id: 'ct-1', name: 'Zirconia Crown', base_price: 1200, category: last.id });
    caseTypesRepo.insert({ id: 'ct-2', name: 'Metal Crown', base_price: 800, category: last.id });

    const res = categoryRepo.deleteWithCascade(last.id);

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('last_category');
    expect(categoryRepo.byId(last.id)).toBeDefined();
    expect(caseTypesRepo.byId('ct-1')).toBeDefined();
    expect(caseTypesRepo.byId('ct-2')).toBeDefined();
    expect(caseTypesRepo.all()).toHaveLength(2);
  });

  it('still cascades when another category remains', () => {
    engine.run('DELETE FROM case_types');
    const [first, second] = categoryRepo.all();
    caseTypesRepo.insert({ id: 'ct-1', name: 'Zirconia Crown', base_price: 1200, category: first.id });

    const res = categoryRepo.deleteWithCascade(first.id);

    expect(res.ok).toBe(true);
    expect(res.removedProducts).toBe(1);
    expect(categoryRepo.byId(first.id)).toBeUndefined();
    expect(categoryRepo.byId(second.id)).toBeDefined();
    expect(caseTypesRepo.byId('ct-1')).toBeUndefined();
  });
});

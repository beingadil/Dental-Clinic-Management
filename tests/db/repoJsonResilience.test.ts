import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  labsRepo,
  casesRepo,
  notificationConfigRepo,
  clinicalSpecsRepo,
} from '../../src/db/repos';

/**
 * SCH-11 - repository read mappers called `JSON.parse` on stored TEXT cells
 * with no guard. One corrupt cell (hand-edited DB, old importer, truncated
 * value) threw during boot hydration, at the top of the render tree, so the
 * whole app failed to start instead of degrading one field.
 *
 * Every read path below must return its typed default, never throw.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-json', name: 'JSON Lab' });
});

const seedCase = () =>
  casesRepo.insert({
    case_number: 'DS-0001',
    lab_id: 'lab-json',
    lab_name: 'JSON Lab',
    doctor_name: 'Dr JSON',
    selected_teeth: [11],
    tooth_details: { 11: { shade: 'A2' } },
    delivery_date: '2026-10-01',
  });

describe('SCH-11 corrupt JSON in repository read paths', () => {
  it('lists a case whose selected_teeth cell is not JSON, with [] instead of throwing', () => {
    const c = seedCase();
    engine.run("UPDATE cases SET selected_teeth = 'not json' WHERE id = ?", [c.id]);

    const rows = casesRepo.all();

    expect(rows).toHaveLength(1);
    expect(rows[0].selected_teeth).toEqual([]);
  });

  it('lists a case whose tooth_details cell is not JSON, with undefined instead of throwing', () => {
    const c = seedCase();
    engine.run("UPDATE cases SET tooth_details = '{broken' WHERE id = ?", [c.id]);

    const rows = casesRepo.all();

    expect(rows).toHaveLength(1);
    expect(rows[0].tooth_details).toBeUndefined();
  });

  it('updates a case whose stored JSON is corrupt instead of throwing', () => {
    const c = seedCase();
    engine.run("UPDATE cases SET selected_teeth = 'not json', tooth_details = '{broken' WHERE id = ?", [c.id]);

    const updated = casesRepo.update(c.id, { selected_teeth: [12] });

    expect(updated.selected_teeth).toEqual([12]);
    expect(updated.tooth_details).toEqual({});
  });

  it('returns undefined for a corrupt notification config instead of throwing', () => {
    notificationConfigRepo.set({ email: true });
    engine.run("UPDATE notification_config SET config_json = '{oops' WHERE id = 1");

    expect(() => notificationConfigRepo.get()).not.toThrow();
    expect(notificationConfigRepo.get()).toBeUndefined();
  });

  it('returns [] for corrupt shade guide shades instead of throwing', () => {
    clinicalSpecsRepo.shadeGuides.insert({ id: 'sg-1', name: 'Vita', system: 'vita_classical', shades: ['A1', 'A2'] });
    engine.run("UPDATE shade_guides SET shades = 'not json' WHERE id = 'sg-1'");

    const guides = clinicalSpecsRepo.shadeGuides.all();

    expect(guides).toHaveLength(1);
    expect(guides[0].shades).toEqual([]);
  });

  it('returns [] for corrupt implant brand models instead of throwing', () => {
    clinicalSpecsRepo.implantBrands.insert({ id: 'ib-1', name: 'Straumann', popular_models: ['BLX'] });
    engine.run("UPDATE implant_brands SET popular_models = '{oops' WHERE id = 'ib-1'");

    const brands = clinicalSpecsRepo.implantBrands.all();

    expect(brands).toHaveLength(1);
    expect(brands[0].popular_models).toEqual([]);
  });
});

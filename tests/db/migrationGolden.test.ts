import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { MIGRATIONS, type Migration } from '../../src/db/migrations';

/**
 * APPEND-ONLY, ENFORCED.
 *
 * A migration that has shipped already ran on real databases. Editing it
 * changes nothing for them (the ledger records it as applied) but every fresh
 * install gets the new SQL - two schemas under one version number, which is
 * how a column "exists" on one machine and not another.
 *
 * Every migration's content is pinned by hash. Adding a migration passes;
 * changing an applied one fails. Regenerate deliberately after REVIEWING the
 * change:
 *
 *   UPDATE_MIGRATION_GOLDEN=1 npx vitest run tests/db/migrationGolden.test.ts
 */
const GOLDEN = new URL('./migration-golden.json', import.meta.url);

const digest = (m: Migration): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        version: m.version,
        name: m.name,
        statements: m.statements,
        rebuildsTable: !!m.rebuildsTable,
      }),
    )
    .digest('hex');

describe('migrations are append-only', () => {
  const current: Record<string, string> = Object.fromEntries(
    MIGRATIONS.map((m) => [String(m.version), digest(m)]),
  );

  it('no applied migration was edited', () => {
    if (process.env.UPDATE_MIGRATION_GOLDEN === '1') {
      writeFileSync(GOLDEN, `${JSON.stringify(current, null, 2)}\n`);
    }
    if (!existsSync(GOLDEN)) {
      throw new Error(
        'tests/db/migration-golden.json is missing - create it with ' +
          'UPDATE_MIGRATION_GOLDEN=1 npx vitest run tests/db/migrationGolden.test.ts',
      );
    }
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
    for (const [version, hash] of Object.entries(golden)) {
      expect(
        current[version],
        `migration ${version} changed - never edit an applied migration; add a new one`,
      ).toBe(hash);
    }
  });

  it('has no duplicate version numbers', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
  });
});

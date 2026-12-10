import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Source-level pins for the production boot contract.
 *
 * These are wiring guarantees, not logic: a unit test cannot observe that a
 * call is missing from the boot path, and both failures below are silent -
 * backups simply never run, or an unsafe update channel quietly comes back.
 */

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('production boot guards', () => {
  it('starts the backup scheduler at boot, not only from Settings', () => {
    // It used to be called only from SettingsView, so a clinic PC that never
    // opened Settings had no automatic backups at all.
    expect(read('src/main.tsx')).toContain('initBackupScheduler()');
  });

  it('materialises recurring expenses at boot, not on first visit', () => {
    // A monthly rent row that only exists after someone opens the Expenses
    // screen is missing from every report until then.
    expect(read('src/main.tsx')).toContain('materializeRecurring(loadExpenses())');
  });

  it('keeps hot patches off in production', async () => {
    const { HOT_PATCH_ENABLED } = await import('../../src/services/updateService');
    expect(HOT_PATCH_ENABLED).toBe(false);
    // The offer path must actually be gated - a flipped constant nothing
    // reads would look disabled and still offer patches.
    expect(read('src/services/updateInstaller.ts')).toMatch(/if \(HOT_PATCH_ENABLED\)/);
  });
});

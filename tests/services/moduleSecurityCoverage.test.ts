import { describe, it, expect } from 'vitest';
import { LOCKABLE_MODULES, moduleForView } from '../../src/services/moduleSecurity';
import { REPORTS_ENTRY_ID, REPORTS_TABS } from '../../src/components/common/financeTabs';

/**
 * Coverage guard for the Module Security registry.
 *
 * `LOCKABLE_MODULES` is what the shell gates on: every `ModuleAccessGate` in
 * App.tsx passes its module id from that union, and Settings → Module Security
 * renders one picker row per entry. The dangerous failure mode is not a broken
 * lock — it is a *new destination* that nobody added to this list. It would open
 * with no password offered for it anywhere in the UI, and nothing would fail:
 * locked modules keep working, so the gap is silent.
 *
 * This test enumerates every view id the shell can render and pins the registry
 * to it in both directions:
 *   · every shell view resolves to a module (Settings excepted by design);
 *   · a view is never owned by two modules (the first match would silently win);
 *   · the registry never lists a view the shell cannot show (a stale id would
 *     look like protection in the picker and gate nothing).
 *
 * When a new tab lands in the rail, add its id to SHELL_VIEWS here and to
 * `views` of the module that owns it; this test is what forces that step.
 */

/** Every view id the shell renders outside the Reports group (see App.tsx). */
const SHELL_VIEWS = [
  'dashboard',
  'cases',
  'labs',
  'billing',
  'print-invoices',
  'catalog',
  'notifications',
] as const;

/** The recovery surface — deliberately never lockable. */
const NEVER_LOCKABLE = ['settings'] as const;

const allModuleViews = LOCKABLE_MODULES.flatMap((m) => m.views);

describe('module security registry coverage', () => {
  it('gives every shell view exactly one lockable module', () => {
    for (const view of SHELL_VIEWS) {
      const owner = moduleForView(view);
      expect(owner, `shell view "${view}" has no lockable module`).not.toBeNull();
      expect(
        LOCKABLE_MODULES.find((m) => m.id === owner)!.views,
        `"${view}" is gated as "${owner}" but is missing from that module's views`,
      ).toContain(view);
    }
  });

  it('owns every Reports tab, including the ones added after the registry', () => {
    for (const tab of REPORTS_TABS) {
      expect(moduleForView(tab.id), `reports tab "${tab.id}" is not lockable`).toBe('reports');
    }
    // The rail's landing id is an alias of the first Reports tab, not a fourth
    // destination — it must resolve, but it is not a coverage chip.
    expect(moduleForView(REPORTS_ENTRY_ID)).toBe('reports');
  });

  it('never assigns one view to two modules', () => {
    const seen = new Map<string, string>();
    for (const module of LOCKABLE_MODULES) {
      for (const view of module.views) {
        expect(seen.get(view), `"${view}" is claimed by both ${seen.get(view)} and ${module.id}`).toBeUndefined();
        seen.set(view, module.id);
      }
    }
  });

  it('never lists a view the shell cannot open', () => {
    const shellViews = new Set<string>([...SHELL_VIEWS, ...REPORTS_TABS.map((t) => t.id)]);
    for (const view of allModuleViews) {
      expect(shellViews.has(view), `"${view}" is in the registry but no shell view renders it`).toBe(true);
    }
  });

  it('keeps System Settings out of the lockable registry', () => {
    for (const view of NEVER_LOCKABLE) {
      expect(moduleForView(view)).toBeNull();
      expect(allModuleViews).not.toContain(view);
    }
  });

  it('keeps Billing and Print Invoices behind one password', () => {
    const billing = LOCKABLE_MODULES.find((m) => m.id === 'billing')!;
    expect([...billing.views].sort()).toEqual(['billing', 'print-invoices']);
  });
});

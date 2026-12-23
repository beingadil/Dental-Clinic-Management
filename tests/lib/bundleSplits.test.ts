import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Source-level pins for the startup bundle shape (O5).
 *
 * These are wiring guarantees, not logic: a unit test cannot observe how the
 * production build splits chunks, and the failure is silent - a static import
 * added for convenience quietly puts the whole shell (or a view) back into the
 * first-paint chunk. Measured sizes live in docs/PERF-JOURNAL.md; this file
 * only pins the arrangement that produced them.
 */

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/** Every view the shell can render (App.tsx), one lazy chunk each. */
const VIEWS = [
  'DashboardView',
  'CaseListView',
  'CaseDetailModal',
  'LabListView',
  'BillingView',
  'ReportsView',
  'NotificationsView',
  'SettingsView',
  'CatalogView',
  'PrintInvoicesView',
  'ExpensesView',
];

describe('startup bundle shape', () => {
  it('boots the shell as a lazy chunk so the splash never waits for it', () => {
    const main = read('src/main.tsx');
    // A static import makes the entry chunk evaluate the whole shell before
    // the boot splash can paint.
    expect(main).not.toMatch(/^import App from '\.\/App'/m);
    expect(main).toContain("const appShell = import('./App')");
    expect(main).toContain('const App = lazy(() => appShell)');
    // The gap while the shell evaluates must show the splash, not blank.
    expect(main).toMatch(/<Suspense fallback=\{<BootSplash \/>\}>/);
  });

  it('keeps boot-only services out of the first-paint chunk', () => {
    const main = read('src/main.tsx');
    // Imported at idle / on close instead of at module load.
    for (const mod of ['backupScheduler', 'cloudBackup', 'expenseDomain']) {
      expect(main, mod).not.toMatch(new RegExp(`^import .* from '\\./services/${mod}'`, 'm'));
      expect(main, mod).toContain(`import('./services/${mod}')`);
    }
  });

  it('keeps every view behind its own lazy import', () => {
    const app = read('src/App.tsx');
    for (const view of VIEWS) expect(app, view).toContain(`const ${view} = lazy(`);
  });

  it('gives the view Suspense boundary a real fallback, not null', () => {
    const app = read('src/App.tsx');
    expect(app).toMatch(/<Suspense fallback=\{<ViewLoadingFallback \/>\}>/);
  });
});

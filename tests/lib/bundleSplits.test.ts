import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Source-level pins for the desktop bundle shape.
 *
 * On a local Tauri app there is no network latency to hide behind a chunk
 * fetch: every `lazy()` view turns a sidebar click into a visible stall plus a
 * skeleton flash. The shell and all views are therefore static imports.
 * Measured sizes live in docs/PERF-JOURNAL.md.
 */

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('desktop bundle shape', () => {
  it('boots the shell as a static import (no splash gap from a lazy chunk)', () => {
    const main = read('src/main.tsx');
    expect(main).toMatch(/^import App from '\.\/App'/m);
    expect(main).not.toMatch(/\blazy\(/);
    expect(main).not.toMatch(/<Suspense\b/);
  });

  it('keeps boot-only services out of the first-paint chunk', () => {
    const main = read('src/main.tsx');
    // Imported at idle / on close instead of at module load.
    for (const mod of ['backupScheduler', 'cloudBackup', 'expenseDomain']) {
      expect(main, mod).not.toMatch(new RegExp(`^import .* from '\\./services/${mod}'`, 'm'));
      expect(main, mod).toContain(`import('./services/${mod}')`);
    }
  });

  it('imports every view statically so module switches never wait for a chunk', () => {
    const app = read('src/App.tsx');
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
      'VoiceLayer',
    ];
    for (const view of VIEWS) {
      expect(app, view).toMatch(new RegExp(`^import \\{ ${view} \\} from '`, 'm'));
    }
    expect(app).not.toMatch(/\blazy\(/);
    expect(app).not.toMatch(/<Suspense\b/);
  });
});

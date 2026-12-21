// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * ADV-10: an export filename built from a clinic name can carry characters
 * Windows forbids in a path (`\ / : * ? " < > |`), so the save dialog or the
 * write rejects it and the export is broken for that clinic.
 *
 * The sanitizer belongs in `saveFile`, the one function every export goes
 * through, not in each caller that happens to interpolate a clinic name.
 */
const desktopState = vi.hoisted(() => ({ desktop: false }));
vi.mock('../../src/db/persistence', () => ({
  isDesktop: () => desktopState.desktop,
}));

/* The PDF path asks the same dialog for a destination, so it needs the same
   protection. Stubbed here so the name the dialog receives can be inspected. */
const dialogSave = vi.hoisted(() =>
  vi.fn(async (_opts?: { defaultPath?: string }) => 'C:/tmp/Statement.pdf'),
);
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: dialogSave }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({ path: 'C:/tmp/Statement.pdf', bytes: 1 })),
}));

describe('export filenames', () => {
  let downloads: string[];

  beforeEach(() => {
    desktopState.desktop = false;
    downloads = [];
    /* Capture what the browser download would be named, and keep jsdom from
       actually navigating to the blob URL. */
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
  });

  afterEach(() => {
    desktopState.desktop = false;
    vi.restoreAllMocks();
  });

  it('strips the characters Windows rejects from a clinic-derived name', async () => {
    const { saveFile } = await import('../../src/lib/saveFile');
    const result = await saveFile(
      'Statement_Smile: Dental Care_2026-12-21',
      new Uint8Array([1]),
      { extension: '.csv', mimeType: 'text/csv' },
    );

    expect(result.status).toBe('saved');
    expect(downloads[0]).not.toMatch(/[\\/:*?"<>|]/);
    expect(downloads[0]).toBe('Statement_Smile Dental Care_2026-12-21');
  });

  it('drops a trailing dot or space, which Windows silently strips', async () => {
    const { saveFile } = await import('../../src/lib/saveFile');
    await saveFile('Ledger_A/B Mir Dental. ', new Uint8Array([1]), {
      extension: '.pdf',
      mimeType: 'application/pdf',
    });

    expect(downloads[0]).toBe('Ledger_A B Mir Dental');
  });

  it('falls back to a name when every character was illegal', async () => {
    const { saveFile } = await import('../../src/lib/saveFile');
    await saveFile(':::', new Uint8Array([1]), { extension: '.csv', mimeType: 'text/csv' });

    expect(downloads[0]).toBe('export');
  });

  it('sanitizes the name the PDF save dialog is opened with', async () => {
    desktopState.desktop = true;
    dialogSave.mockClear();
    const { saveAsPdf } = await import('../../src/lib/saveAsPdf');

    const result = await saveAsPdf('Statement_Smile: Dental_Care_2026-12-21.pdf');

    expect(result.status).toBe('saved');
    expect(dialogSave).toHaveBeenCalledTimes(1);
    const opts = dialogSave.mock.calls[0][0] as unknown as { defaultPath: string };
    expect(opts.defaultPath).toBe('Statement_Smile Dental_Care_2026-12-21.pdf');
  });
});

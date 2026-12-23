import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * ADV-18: `downloadCSV` discarded the save promise, so a quota error, an
 * invalid path or a `save_file_bytes` refusal produced no message at all and
 * the operator believed the CSV was written.
 */
const saveTextFile = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/saveFile', () => ({ saveTextFile }));

import { downloadCSV } from '../../src/services/csvExport';

describe('downloadCSV', () => {
  beforeEach(() => saveTextFile.mockReset());

  it('hands a failed save back to the caller', async () => {
    saveTextFile.mockResolvedValue({ status: 'error', message: 'disk full' });

    await expect(downloadCSV('Invoices', [['a']])).resolves.toEqual({
      status: 'error',
      message: 'disk full',
    });
  });

  it('hands a successful save back to the caller', async () => {
    saveTextFile.mockResolvedValue({ status: 'saved', path: 'Invoices.csv', bytes: 3 });

    await expect(downloadCSV('Invoices', [['a']])).resolves.toMatchObject({ status: 'saved' });
  });
});

describe('the downloadCSV call sites', () => {
  const src = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

  it('report a failed CSV export through the toast in the billing UI', () => {
    for (const file of [
      'src/components/billing/BillingView.tsx',
      'src/components/billing/ClinicStatementModal.tsx',
    ]) {
      expect(src(file), file).toMatch(/status === 'error'[\s\S]{0,160}?showToast/);
    }
  });

  it('report a failed CSV export in the voice tool answer', () => {
    expect(src('src/services/voiceRegistry.ts')).toMatch(/await downloadCSV[\s\S]{0,400}?status === 'error'/);
  });
});

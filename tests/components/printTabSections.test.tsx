// @vitest-environment jsdom
/**
 * 08-004: Settings -> Print bypassed the statement's adoption/exclusion
 * markers. It loaded with the plain loader (so it could show a different list
 * from the one the statement prints) and unticking Bank never wrote the
 * marker, so the next statement load re-adopted it.
 *
 * These tests drive the real tab against a real in-memory database: the
 * marker is a settings row, and the point is that it survives a reload.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  isStatementBankExcluded,
  loadStatementSectionsAdoptingBank,
  saveDocumentSections,
} from '../../src/services/printSettings';
import { DEFAULT_ENABLED } from '../../src/components/print/printRenderer';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({ brandingSettings: { bankName: 'HBL Bank' } }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { PrintTab } from '../../src/components/settings/PrintTab';

beforeEach(async () => {
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate();
  setDatabase(eng);
});

afterEach(cleanup);

/** Switch the picker to Statement and return its Bank row button. */
const openStatementBank = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Statement/ }));
  return screen.getByRole('button', { name: /Bank payment details/ });
};

describe('Settings -> Print section markers (08-004)', () => {
  it('adopts the bank into a legacy statement list on load', () => {
    saveDocumentSections('statement', DEFAULT_ENABLED.statement.filter((id) => id !== 'bank'));
    render(<PrintTab />);

    // The plain loader used to show Bank unticked even though the statement
    // would have printed it.
    expect(openStatementBank().getAttribute('aria-pressed')).toBe('true');
  });

  it('unticking bank writes the exclusion marker and survives a reload', () => {
    saveDocumentSections('statement', [...DEFAULT_ENABLED.statement]);
    render(<PrintTab />);

    const bank = openStatementBank();
    expect(bank.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(bank);
    expect(isStatementBankExcluded()).toBe(true);

    cleanup();
    render(<PrintTab />);
    expect(openStatementBank().getAttribute('aria-pressed')).toBe('false');
    // What the next statement print would load.
    expect(loadStatementSectionsAdoptingBank(DEFAULT_ENABLED.statement, true)).not.toContain('bank');
  });

  it('edits only the documents these lists actually print (08-005)', () => {
    // Nothing renders PrintDocument with kind="receipt" or "job_slip" in
    // production - the real receipt is bespoke and the slips are cards - so a
    // Job Slip / Receipt editor claimed to control paper it never touches.
    render(<PrintTab />);
    expect(screen.getAllByRole('button', { name: /^Invoice/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /^Statement/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /^Job Slip/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Receipt/ })).toBeNull();
  });
});

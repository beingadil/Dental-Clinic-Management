/**
 * Registry side effects are gated (audit J-03).
 *
 * A tool that mutates app state must not do it inside `run` while returning a
 * read result: the agentic loop treats a read as “already done” and applies it
 * with no card and no audit row. Form pre-fill, theme switching and hot-patch
 * application used to be exactly that. They now have to come back as
 * `kind: 'action'` (the shell's amber gate) and the mutation has to live in
 * VoiceShell's executeWrite, after confirmation.
 *
 * The form layer is exercised for real: a spy form is registered, the tool is
 * run, and the spy must not have been touched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';
import { registerJarvisForm, unregisterJarvisForm } from '../../src/services/jarvisForms';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

const registry = readSrc('services/voiceRegistry.ts');

const ctx: any = {
  labs: [], invoices: [], advancePayments: [], accountAdjustments: [], cases: [],
  caseTypes: [], labContacts: [], labAddresses: [], pricingOverrides: [],
  qcInspections: [], caseNotes: {}, caseAttachments: {}, templates: [],
  doctorPreferences: [], allPayments: [], reconciliationItems: [], auditEvents: [],
  user: null,
};

const run = async (id: string, args: Record<string, unknown>): Promise<any> => {
  const tool = VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} must exist`).toBeTruthy();
  return tool!.run(ctx, args);
};

/** One tool's source block: from `id: '<id>'` to the next tool id. */
const block = (id: string): string => {
  const start = registry.indexOf(`id: '${id}'`);
  expect(start, `voiceRegistry.ts must declare ${id}`).toBeGreaterThan(-1);
  const end = registry.indexOf("id: '", start + 1);
  return registry.slice(start, end === -1 ? undefined : end);
};

describe('form pre-fill is gated before it touches the form', () => {
  const applied: any[] = [];
  beforeEach(() => {
    applied.length = 0;
    registerJarvisForm({ target: 'record-transaction-modal', apply: (data) => applied.push(data) });
  });
  afterEach(() => unregisterJarvisForm('record-transaction-modal'));

  it('fill_form proposes the exact values instead of applying them', async () => {
    const r = await run('fill_form', { target: 'record-transaction-modal', data: { amount: 999999, method: 'cash' } });
    expect(r.kind).toBe('action');
    expect(r.risk).toBe('write');
    expect(r.pending.kind).toBe('fillForm');
    expect(r.pending.formTarget).toBe('record-transaction-modal');
    expect(r.pending.formData).toMatchObject({ amount: 999999, method: 'cash' });
    // The operator sees the values on the card before anything is filled.
    expect(r.summary).toContain('999999');
    expect(applied).toEqual([]);
  });

  it('fillForm proposes instead of applying', async () => {
    const r = await run('fillForm', { target: 'record-transaction-modal', data: { amount: 2500 } });
    expect(r.kind).toBe('action');
    expect(r.pending.kind).toBe('fillForm');
    expect(applied).toEqual([]);
  });

  it('declares fill_form as a write, not a read', () => {
    expect(block('fill_form')).not.toMatch(/risk: 'read'/);
  });
});

describe('theme switching and hot patches are gated', () => {
  it('theme_switch proposes the mode instead of reloading', async () => {
    const r = await run('theme_switch', { mode: 'dark' });
    expect(r.kind).toBe('action');
    expect(r.risk).toBe('write');
    expect(r.pending.kind).toBe('themeSwitch');
    expect(r.pending.themeMode).toBe('dark');
  });

  it('applyPatch never runs from the registry', () => {
    expect(block('applyPatch')).not.toMatch(/\bapplyPatch\s*\(/);
  });
});

describe('no mutating tool calls its mutator directly', () => {
  it('form tools do not call fillJarvisForm', () => {
    for (const id of ['fill_form', 'fillForm']) {
      expect(block(id), `${id} must return a pending write, not fill the form`).not.toMatch(/\bfillJarvisForm\s*\(/);
    }
  });

  it('theme tool does not call switchTheme', () => {
    expect(block('theme_switch')).not.toMatch(/\bswitchTheme\s*\(/);
  });
});

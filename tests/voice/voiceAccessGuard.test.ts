/**
 * AUTH-04 / J-01 · the module password and RBAC view permissions are not
 * bypassable through the voice assistant.
 *
 * The old check was the orb-open guard in VoiceShell, which looked at the
 * CURRENT view only. Voice opened from Settings (never lockable) could read
 * Billing data through tools, because tool dispatch itself was unguarded, and
 * `navigate` could open any view regardless of the caller's permissions.
 *
 * These tests are registry-level (no React): every tool is classified by the
 * views it reads, and the dispatch wrapper refuses when a module behind those
 * views is password-locked or when the signed-in user lacks the permission the
 * rail's NAV_ACTION resolver demands. The module store is mocked so a test can
 * say "Billing is locked" without a database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProfile } from '../../src/types';

const lockState = vi.hoisted(() => ({
  locked: new Set<string>(),
  unlocked: new Set<string>(),
}));

vi.mock('../../src/services/moduleSecurity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/moduleSecurity')>();
  return {
    ...actual,
    isModuleLockEnabled: (id: string) => lockState.locked.has(id),
    isModuleUnlocked: (id: string) => lockState.unlocked.has(id),
  };
});

import * as voice from '../../src/services/voiceRegistry';

/** A custom-role user with exactly the given permissions. */
const userWith = (permissions: string[], extra: Partial<UserProfile> = {}): UserProfile => ({
  id: 'u-voice',
  name: 'Voice Fixture',
  username: 'voice',
  email: 'voice@localhost',
  role: 'Custom Role',
  permissions,
  isSuperAdmin: false,
  ...extra,
} as unknown as UserProfile);

const ctx = (user: UserProfile | null) => ({
  labs: [], invoices: [], advancePayments: [], accountAdjustments: [], cases: [],
  caseTypes: [], labContacts: [], labAddresses: [], pricingOverrides: [],
  qcInspections: [], caseNotes: {}, caseAttachments: {}, templates: [],
  doctorPreferences: [], allPayments: [], reconciliationItems: [], auditEvents: [],
  savedVouchers: [], user,
} as any);

const run = (id: string, user: UserProfile | null, args: Record<string, unknown> = {}): Promise<any> => {
  const tool = voice.VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} is registered`).toBeTruthy();
  return Promise.resolve(tool!.run(ctx(user), args)) as Promise<any>;
};

const text = (result: any): string => String(result?.text ?? '');

beforeEach(() => {
  lockState.locked.clear();
  lockState.unlocked.clear();
});

describe('every voice tool is classified by the views it reads', () => {
  it('has an access mapping for every registered tool', () => {
    const map = (voice as unknown as { TOOL_VIEWS?: Record<string, string[]> }).TOOL_VIEWS;
    expect(map, 'voiceRegistry must export TOOL_VIEWS').toBeTruthy();
    const missing = voice.VOICE_TOOLS.map((t) => t.id).filter((id) => !(id in (map as Record<string, string[]>)));
    expect(missing, `unclassified tool(s): ${missing.join(', ')}`).toEqual([]);
  });

  it('maps each data tool to the module it reads', () => {
    const modulesFor = (voice as unknown as { toolModules?: (id: string) => string[] }).toolModules;
    expect(modulesFor, 'voiceRegistry must export toolModules').toBeTruthy();
    expect(modulesFor!('payments_list')).toContain('billing');
    expect(modulesFor!('statement')).toContain('reports');
    expect(modulesFor!('case_detail')).toContain('cases');
    expect(modulesFor!('case_types_list')).toContain('catalog');
    expect(modulesFor!('get_doctor_preferred_lab')).toContain('labs');
    expect(modulesFor!('help')).toEqual([]);
  });
});

describe('module password', () => {
  it('refuses Billing data while Billing is locked, even when voice was opened from Settings', async () => {
    lockState.locked.add('billing');
    // Settings is never lockable, so the old current-view check saw "unlocked".
    const result = await run('payments_list', userWith(['settings:view', 'billing:view']));
    expect(text(result)).toMatch(/Billing & Invoices.*locked/i);
    expect(text(result)).not.toMatch(/No payments recorded/);
  });

  it('allows the same tool once the module has been unlocked for this visit', async () => {
    lockState.locked.add('billing');
    lockState.unlocked.add('billing');
    const result = await run('payments_list', userWith(['billing:view']));
    expect(text(result)).toBe('No payments recorded.');
  });

  it('refuses Reports reads while Reports is locked', async () => {
    lockState.locked.add('reports');
    const result = await run('statement', userWith(['reports:view']), { clinic: 'Mir Dental' });
    expect(text(result)).toMatch(/Analytics & Reports.*locked/i);
  });

  it('does not exempt a Super Admin from the shared module password', async () => {
    lockState.locked.add('billing');
    const result = await run('payments_list', userWith([], { isSuperAdmin: true, role: 'Super Admin' }));
    expect(text(result)).toMatch(/Billing & Invoices.*locked/i);
  });
});

describe('view permission', () => {
  it('refuses Billing data to a user without billing:view', async () => {
    const result = await run('payments_list', userWith(['settings:view']));
    expect(text(result)).toMatch(/billing:view/);
  });

  it('refuses a case read to a user without cases:view', async () => {
    const result = await run('case_detail', userWith(['billing:view']), { caseNumber: 'DS-0001' });
    expect(text(result)).toMatch(/cases:view/);
  });

  it('keeps a tool that reads no app data open to any signed-in user', async () => {
    const result = await run('help', userWith(['dashboard:view']));
    expect(text(result)).toMatch(/Everything voice can do/);
  });
});

describe('navigation from voice', () => {
  it('refuses to navigate to Billing without billing:view', async () => {
    const result = await run('navigate', userWith(['settings:view']), { view: 'billing' });
    expect(result.navigateTo).toBeUndefined();
    expect(text(result)).toMatch(/billing:view/);
  });

  it('refuses to navigate into a locked module even with the permission', async () => {
    lockState.locked.add('billing');
    const result = await run('navigate', userWith(['billing:view']), { view: 'billing' });
    expect(result.navigateTo).toBeUndefined();
    expect(text(result)).toMatch(/locked/i);
  });

  it('opens a view the rail would allow', async () => {
    const result = await run('navigate', userWith(['billing:view']), { view: 'billing' });
    expect(result.navigateTo).toBe('billing');
  });

  it('uses the shared reports resolver for Reports tab ids', async () => {
    // "vouchers" resolves to the statements tab, which the rail gates with reports:view.
    const result = await run('navigate', userWith(['billing:view']), { view: 'vouchers' });
    expect(result.navigateTo).toBeUndefined();
    expect(text(result)).toMatch(/reports:view/);
  });
});

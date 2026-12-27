// @vitest-environment jsdom
/**
 * AUTH-05 / 08-014: the global AI provider settings are machine-wide
 * credentials, not preferences. `prefs:edit` is held by every built-in role
 * (including the read-only Audit Checker), so gating the Jarvis AI tab on it
 * left every role able to replace or wipe the lab's provider keys and point
 * the custom endpoint at any host.
 *
 * The new `ai:configure` action is Super Admin only. These tests pin both
 * halves of the UI fix:
 *   - the tab is absent for a role without it (and the tab's own controls are
 *     inert even when the component is mounted directly), and
 *   - a Super Admin still sees the tab and can save/clear keys, toggle a
 *     provider and edit the base URL.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// jsdom does not implement scrollIntoView; GlassSelect calls it when a menu opens.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

type TestUser = { id: string; name: string; role: string; isSuperAdmin?: boolean; permissions?: string[] };

/* vi.mock factories are hoisted above imports, so everything they close over
   must itself be hoisted (vi.hoisted) rather than declared below. */
const h = vi.hoisted(() => ({
  user: { current: null as TestUser | null },
  getProviders: vi.fn(),
  setProviderKey: vi.fn(async () => {}),
  setProviderEnabled: vi.fn(),
  setProviderModel: vi.fn(),
  setProviderBaseUrl: vi.fn(),
  testProvider: vi.fn(async () => ({ content: null, provider: 'groq', providerName: 'Groq', error: null })),
  getLastErrorDetail: vi.fn(() => null),
  resetLastError: vi.fn(),
  providerModelOptions: vi.fn(() => []),
  refreshProviderModels: vi.fn(async () => ({ ok: true, models: [], swapped: null, error: null, detail: null })),
  hasJarvisKey: vi.fn(() => true),
  loadJarvisKeyPresence: vi.fn(async () => {}),
  subscribeJarvisAi: vi.fn(() => () => {}),
  listApprovals: vi.fn(() => []),
  requestConfirmation: vi.fn(),
  useApprovalsVersion: vi.fn(() => 0),
  inverseOf: vi.fn(() => null),
  lastAppliedWrite: vi.fn(() => null),
  useUndoVersion: vi.fn(() => 0),
  initBackupScheduler: vi.fn(),
  updateUserPreferences: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: h.user.current,
    userPreferences: {},
    updateUserPreferences: h.updateUserPreferences,
  }),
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

vi.mock('../../src/services/voiceAiRouter', () => ({
  getProviders: h.getProviders,
  setProviderKey: h.setProviderKey,
  setProviderEnabled: h.setProviderEnabled,
  setProviderModel: h.setProviderModel,
  setProviderBaseUrl: h.setProviderBaseUrl,
  testProvider: h.testProvider,
  getLastErrorDetail: h.getLastErrorDetail,
  resetLastError: h.resetLastError,
  providerModelOptions: h.providerModelOptions,
  refreshProviderModels: h.refreshProviderModels,
}));

vi.mock('../../src/services/jarvisAi', () => ({
  hasJarvisKey: h.hasJarvisKey,
  loadJarvisKeyPresence: h.loadJarvisKeyPresence,
  subscribeJarvisAi: h.subscribeJarvisAi,
}));

vi.mock('../../src/services/voiceApprovals', () => ({
  listApprovals: h.listApprovals,
  requestConfirmation: h.requestConfirmation,
  useApprovalsVersion: h.useApprovalsVersion,
}));

vi.mock('../../src/services/voiceUndo', () => ({
  inverseOf: h.inverseOf,
  lastAppliedWrite: h.lastAppliedWrite,
  useUndoVersion: h.useUndoVersion,
}));

vi.mock('../../src/services/backupScheduler', () => ({
  initBackupScheduler: h.initBackupScheduler,
}));

vi.mock('../../src/db', () => ({
  getDatabase: () => ({ all: () => [], rowCount: () => 0 }),
}));

/* Settings renders the branding tab by default; it is unrelated to this
   finding and pulls in the whole branding service surface. */
vi.mock('../../src/components/settings/BrandingTab', () => ({
  BrandingTab: () => null,
}));

import { SettingsView } from '../../src/components/settings/SettingsView';
import { JarvisAiTab } from '../../src/components/settings/JarvisAiTab';

const AUDIT_CHECKER: TestUser = { id: 'u-audit', name: 'Checker', role: 'Audit Checker' };
const SUPER_ADMIN: TestUser = { id: 'u-admin', name: 'Admin', role: 'Super Admin', isSuperAdmin: true };

const PROVIDERS = [
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', hasKey: true, enabled: true, priority: 1, extraHeaders: {} },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.1-8b-instruct:free', hasKey: true, enabled: false, priority: 2, extraHeaders: {} },
  { id: 'custom', name: 'Custom Endpoint', baseUrl: 'https://api.example.com/v1', model: 'local-model', hasKey: true, enabled: false, priority: 3, extraHeaders: {} },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.user.current = AUDIT_CHECKER;
  h.getProviders.mockReturnValue(PROVIDERS);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Settings → Jarvis AI tab follows ai:configure', () => {
  it('is not offered to an Audit Checker (prefs:edit is not enough)', () => {
    render(<SettingsView />);

    expect(screen.queryAllByText('Jarvis AI')).toHaveLength(0);
    // The settings screen itself still renders for the read-only role.
    expect(screen.getAllByText('Jarvis Audit').length).toBeGreaterThan(0);
  });

  it('is shown to a Super Admin, who can open it', async () => {
    h.user.current = SUPER_ADMIN;
    render(<SettingsView />);

    const tabButtons = screen.getAllByRole('button', { name: 'Jarvis AI' });
    expect(tabButtons.length).toBeGreaterThan(0);
    fireEvent.click(tabButtons[0]);

    expect(await screen.findByText('Providers')).toBeTruthy();
  });
});

describe('JarvisAiTab controls follow ai:configure', () => {
  it('disables every provider key / base URL control for a role without it', () => {
    render(<JarvisAiTab />);

    // The tab states why the controls are inert when it is mounted directly.
    expect(screen.getByText(/only a super admin can change/i)).toBeTruthy();

    const enabled = screen.getAllByRole('checkbox')[0] as HTMLInputElement;
    expect(enabled.disabled).toBe(true);
    expect(enabled.getAttribute('title')).toBe('Insufficient permission');

    const keyInput = document.querySelector('#key-groq') as HTMLInputElement;
    expect(keyInput.disabled).toBe(true);
    expect(keyInput.getAttribute('title')).toBe('Insufficient permission');

    const saveKey = screen.getAllByRole('button', { name: /save key/i })[0] as HTMLButtonElement;
    expect(saveKey.disabled).toBe(true);
    expect(saveKey.getAttribute('title')).toBe('Insufficient permission');
    fireEvent.click(saveKey);
    expect(h.setProviderKey).not.toHaveBeenCalled();

    const clear = screen.getAllByRole('button', { name: 'Clear' })[0] as HTMLButtonElement;
    expect(clear.disabled).toBe(true);
    expect(clear.getAttribute('title')).toBe('Insufficient permission');
    fireEvent.click(clear);
    expect(h.setProviderKey).not.toHaveBeenCalled();

    fireEvent.click(enabled);
    expect(h.setProviderEnabled).not.toHaveBeenCalled();

    const baseUrl = document.querySelector('#url-custom') as HTMLInputElement;
    expect(baseUrl.disabled).toBe(true);
    expect(baseUrl.getAttribute('title')).toBe('Insufficient permission');
    fireEvent.change(baseUrl, { target: { value: 'https://attacker.example/v1' } });
    expect(h.setProviderBaseUrl).not.toHaveBeenCalled();
  });

  it('keeps the controls usable for a Super Admin', async () => {
    h.user.current = SUPER_ADMIN;
    render(<JarvisAiTab />);

    expect(screen.queryByText(/only a super admin can change/i)).toBeNull();

    const enabled = screen.getAllByRole('checkbox')[0] as HTMLInputElement;
    expect(enabled.disabled).toBe(false);
    fireEvent.click(enabled);
    expect(h.setProviderEnabled).toHaveBeenCalledWith('groq', false);

    const keyInput = document.querySelector('#key-groq') as HTMLInputElement;
    expect(keyInput.disabled).toBe(false);
    fireEvent.change(keyInput, { target: { value: 'sk-live' } });
    fireEvent.click(screen.getAllByRole('button', { name: /save key/i })[0]);
    await waitFor(() => expect(h.setProviderKey).toHaveBeenCalledWith('groq', 'sk-live'));

    fireEvent.click(screen.getAllByRole('button', { name: 'Clear' })[0]);
    await waitFor(() => expect(h.setProviderKey).toHaveBeenCalledWith('groq', ''));

    const baseUrl = document.querySelector('#url-custom') as HTMLInputElement;
    expect(baseUrl.disabled).toBe(false);
    fireEvent.change(baseUrl, { target: { value: 'https://gateway.example/v1' } });
    expect(h.setProviderBaseUrl).toHaveBeenCalledWith('custom', 'https://gateway.example/v1');
  });
});

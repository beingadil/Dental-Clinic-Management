// @vitest-environment jsdom
/**
 * RB-20 / J-14 · the `jarvis-ui-action` listener is authenticated.
 *
 * Rust stamps every action it emits with a per-process nonce (served to the
 * page by `jarvis_ui_action_nonce`) and refuses unknown kinds/targets before
 * emitting. The listener must check the nonce itself and re-check the target:
 * the event is just a string on a bus, and `capabilities/default.json` is the
 * only thing that used to stop any webview script from emitting it.
 *
 * The Tauri API is externalized, so this installs the same minimal IPC bridge
 * `navigationGuard.test.tsx` uses and captures the callback the real
 * `listen()` registers.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import { registerJarvisForm, unregisterJarvisForm } from '../../src/services/jarvisForms';
import { __resetJarvisAuditForTests, getJarvisAuditLog } from '../../src/services/jarvisAudit';

const shell = vi.hoisted(() => ({
  setCurrentView: vi.fn(),
  user: { id: 'u-ui-action', name: 'UI Action Fixture' },
}));

vi.mock('../../src/context/AppContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/context/AppContext')>();
  const value = { setCurrentView: shell.setCurrentView, user: shell.user };
  return {
    ...actual,
    useApp: () => value,
    useAppData: () => value,
    useAppCases: () => value,

    useAppBilling: () => value,

    useAppLabs: () => value,

    useAppNotifications: () => value,

    useAppAudit: () => value,

    useAppCascade: () => value,

    useAppSettings: () => value,

    useAppAuth: () => value,
    useAppActions: () => value,
    useAppUi: () => value,
    useAppToast: () => value,
  };
});

import { JarvisProvider } from '../../src/context/JarvisProvider';

const NONCE = 'test-process-nonce';
const eventListeners: Record<string, (event: { payload: unknown }) => void> = {};

const installTauriBridge = () => {
  const callbacks = new Map<number, (event: unknown) => void>();
  const live = new Map<string, number>();
  let nextId = 1;
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    transformCallback: (cb: (event: unknown) => void) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    invoke: async (cmd: string, args: { event?: string; handler?: number; eventId?: number }) => {
      if (cmd === 'jarvis_ui_action_nonce') return NONCE;
      if (cmd === 'plugin:event|listen') {
        live.set(args.event!, args.handler!);
        eventListeners[args.event!] = (event) => callbacks.get(args.handler!)?.(event);
        return args.handler;
      }
      if (cmd === 'plugin:event|unlisten' && live.get(args.event!) === args.eventId) {
        live.delete(args.event!);
        delete eventListeners[args.event!];
      }
      return undefined;
    },
  };
  (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };
};

const dispatch = (payload: unknown) =>
  act(() => eventListeners['jarvis-ui-action']({ payload }));

beforeEach(() => {
  __resetJarvisAuditForTests();
  shell.setCurrentView.mockReset();
  for (const key of Object.keys(eventListeners)) delete eventListeners[key];
  installTauriBridge();
});

afterEach(() => {
  cleanup();
  unregisterJarvisForm('case-detail-modal');
});

const mount = async () => {
  render(
    <JarvisProvider>
      <span />
    </JarvisProvider>,
  );
  await waitFor(() => expect(eventListeners['jarvis-ui-action']).toBeTruthy());
};

describe('the JarvisProvider listener', () => {
  it('applies only nonce-matched, allowlisted actions and audits what it applied', async () => {
    await mount();

    dispatch({ action: 'navigate', target: 'billing', data: null, nonce: NONCE });
    expect(shell.setCurrentView).toHaveBeenCalledWith('billing');

    dispatch({ action: 'navigate', target: 'settings', data: null }); // no nonce
    dispatch({ action: 'navigate', target: 'settings', data: null, nonce: 'wrong-nonce' });
    dispatch({ action: 'navigate', target: 'not-a-shell-view', data: null, nonce: NONCE });
    dispatch({ action: 'run_shell', target: 'billing', data: null, nonce: NONCE });

    expect(shell.setCurrentView).toHaveBeenCalledTimes(1);
    expect(getJarvisAuditLog()).toHaveLength(1);
    expect(getJarvisAuditLog()[0]).toMatchObject({ action: 'navigate', target: 'billing', risk: 'read' });
  });

  it('fills a registered form on a valid fill_form and drops an unregistered target', async () => {
    const apply = vi.fn();
    registerJarvisForm({ target: 'case-detail-modal', apply });
    await mount();

    dispatch({
      action: 'fill_form',
      target: 'case-detail-modal',
      data: { patientName: 'Ayesha', shade: ['A1'] },
      nonce: NONCE,
    });
    expect(apply).toHaveBeenCalledWith({ patientName: 'Ayesha', shade: ['A1'] });

    dispatch({ action: 'fill_form', target: 'record-transaction-modal', data: { amount: 500 }, nonce: NONCE });
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

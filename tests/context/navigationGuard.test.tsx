// @vitest-environment jsdom
/**
 * AUTH-19 / SHELL-04 · view permissions are not a rail decoration.
 *
 * The rail was the only place that mapped a view id to the permission it needs.
 * The header menu, dashboard cards, notifications, Jarvis and the voice shell
 * all reach `setCurrentView` directly, so a custom role without `billing:view`
 * could still open Billing from any of them and read the register. The map and
 * the check now live in the context (one function, every caller), and these
 * tests pin both halves: the table for every view id, and the real setter the
 * header and Jarvis receive from `useApp()`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { labsRepo, usersRepo } from '../../src/db/repos';
import { REPORTS_NAV } from '../../src/components/common/financeTabs';
import type { UserProfile } from '../../src/types';

/**
 * The auth domain is replaced by a fixture so the provider boots with a real
 * signed-in user without a password round-trip through PBKDF2 and the at-rest
 * key index. Everything under test - the context state, the guard, the
 * components - is the real code.
 */
const authState = vi.hoisted(() => ({ user: null as unknown as UserProfile | null }));

vi.mock('../../src/context/hooks/useAuthDomain', async () => {
  const React = await import('react');
  return {
    useAuthDomain: (deps: { setUser: (u: UserProfile | null) => void }) => {
      React.useEffect(() => {
        deps.setUser(authState.user);
      }, [deps.setUser]);
      return {
        createInitialAdmin: async () => {},
        login: async () => true,
        logout: () => {},
        addUser: async () => undefined,
        updateUser: () => {},
        deleteUser: () => {},
        changePassword: async () => ({ success: false, message: '' }),
        setUserPermissions: () => {},
        setUserClinicScope: () => {},
        getBackupData: () => ({}),
        wipeAllData: () => {},
      };
    },
  };
});

/* Jarvis applies Rust `jarvis-ui-action` events. The Tauri API is an
   externalized dependency (vi.mock cannot intercept it here), so the test
   installs the minimal IPC bridge the real `listen()` talks to and captures the
   callback exactly as the desktop shell would. */
const eventListeners: Record<string, (event: { payload: unknown }) => void> = {};

const installTauriBridge = () => {
  const callbacks = new Map<number, (event: unknown) => void>();
  /* event id -> the handler still live for it. The provider re-subscribes when
     the context setter changes, and the OLD unlisten resolves after the new
     listen; deleting by event name alone would drop the live listener. */
  const live = new Map<string, number>();
  let nextId = 1;
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    transformCallback: (cb: (event: unknown) => void) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    invoke: async (cmd: string, args: { event?: string; handler?: number; eventId?: number }) => {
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

import {
  AppProvider,
  useApp,
  NAV_ACTION,
  canNavigate,
  navActionFor,
} from '../../src/context/AppContext';
import { JarvisProvider } from '../../src/context/JarvisProvider';
import { Header } from '../../src/components/common/Header';

const userWith = (permissions: string[]): UserProfile =>
  ({
    id: 'u-guard',
    name: 'Guard Fixture',
    username: 'guard',
    email: 'guard@localhost',
    role: 'Custom Role',
    permissions,
    isSuperAdmin: false,
  }) as unknown as UserProfile;

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const Probe: React.FC = () => {
  latest = useApp();
  return null;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-guard', name: 'Guard Clinic', doctor_name: 'Dr Guard' });
  usersRepo.insert({
    id: 'u-guard',
    username: 'guard',
    email: 'guard@localhost',
    name: 'Guard Fixture',
    role: 'Custom Role',
    password_hash: 'x',
    password_salt: 'y',
  });
});

beforeEach(() => {
  latest = null;
});

afterEach(() => {
  cleanup();
});

const boot = async (extra?: React.ReactNode) => {
  render(
    <AppProvider>
      <Probe />
      {extra}
    </AppProvider>,
  );
  await waitFor(() => expect(app().user).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

describe('the NAV_ACTION map', () => {
  it('pins every declared view to the permission it needs', () => {
    for (const [view, action] of Object.entries(NAV_ACTION)) {
      expect(navActionFor(view), `view '${view}'`).toBe(action);
      expect(canNavigate(userWith([action]), view), `view '${view}' with ${action}`).toBe(true);
      expect(canNavigate(userWith([]), view), `view '${view}' without ${action}`).toBe(false);
    }
  });

  it('gates every Reports view behind reports:view', () => {
    for (const entry of REPORTS_NAV) {
      expect(navActionFor(entry.id), `reports view '${entry.id}'`).toBe('reports:view');
      expect(canNavigate(userWith(['reports:view']), entry.id)).toBe(true);
      expect(canNavigate(userWith([]), entry.id)).toBe(false);
    }
  });

  it('falls back to dashboard access for an unknown view id', () => {
    expect(navActionFor('not-a-view')).toBe('dashboard:view');
    expect(canNavigate(userWith(['dashboard:view']), 'not-a-view')).toBe(true);
    expect(canNavigate(userWith([]), 'not-a-view')).toBe(false);
  });
});

describe('the context setter every caller receives', () => {
  it('refuses a view the role cannot open and keeps the current one', async () => {
    authState.user = userWith(['dashboard:view']);
    await boot();

    act(() => app().setCurrentView('billing'));

    expect(app().currentView).toBe('dashboard');
    expect(app().toast?.message).toBe('Insufficient permission');
    expect(app().toast?.type).toBe('error');
  });

  it('opens the same view once the permission is held', async () => {
    authState.user = userWith(['dashboard:view', 'billing:view']);
    await boot();

    act(() => app().setCurrentView('billing'));

    expect(app().currentView).toBe('billing');
  });
});

describe('alternate navigation surfaces', () => {
  it('does not open Settings from the header menu without settings:view', async () => {
    authState.user = userWith(['dashboard:view']);
    await boot(<Header />);

    fireEvent.click(screen.getByLabelText('Account menu'));
    fireEvent.click(screen.getByRole('button', { name: /settings/i }));

    expect(app().currentView).toBe('dashboard');
  });

  it('ignores a Jarvis navigate action to a view the role cannot open', async () => {
    authState.user = userWith(['dashboard:view']);
    installTauriBridge();
    await boot(
      <JarvisProvider>
        <span />
      </JarvisProvider>,
    );

    await waitFor(() => expect(eventListeners['jarvis-ui-action']).toBeTruthy());
    act(() =>
      eventListeners['jarvis-ui-action']({
        payload: { action: 'navigate', target: 'billing', data: null },
      }),
    );

    expect(app().currentView).toBe('dashboard');
  });
});

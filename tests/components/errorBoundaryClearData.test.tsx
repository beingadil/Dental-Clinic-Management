// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ErrorBoundary } from '../../src/components/common/ErrorBoundary';

/**
 * SHELL-16: "Reset workstation local storage cache" removed every `dsw_*` key
 * and reloaded - including `dsw_sqlite_snapshot` (the database fallback when
 * IndexedDB is unavailable), `dsw_auth_index` and the session token. One quiet
 * click could permanently delete the only copy of the database.
 */

const Bomb = () => {
  throw new Error('boom');
};

const resetLink = () => screen.getByRole('button', { name: /reset/i });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dsw_sqlite_snapshot', 'the-database');
  localStorage.setItem('dsw_auth_index', 'login-index');
  localStorage.setItem('dsw_theme', 'dark');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ErrorBoundary data reset (SHELL-16)', () => {
  it('asks for an explicit confirmation instead of wiping on one click', () => {
    render(<ErrorBoundary><Bomb /></ErrorBoundary>);
    fireEvent.click(resetLink());

    // The first click only opens a confirmation; nothing is deleted yet.
    expect(localStorage.getItem('dsw_sqlite_snapshot')).toBe('the-database');
    expect(screen.getByLabelText(/type reset/i)).toBeTruthy();
  });

  it('keeps the database snapshot and auth index after a confirmed reset', () => {
    render(<ErrorBoundary><Bomb /></ErrorBoundary>);
    fireEvent.click(resetLink());
    fireEvent.change(screen.getByLabelText(/type reset/i), { target: { value: 'RESET' } });
    fireEvent.click(screen.getByRole('button', { name: /delete cache and reload/i }));

    expect(localStorage.getItem('dsw_sqlite_snapshot')).toBe('the-database');
    expect(localStorage.getItem('dsw_auth_index')).toBe('login-index');
    expect(localStorage.getItem('dsw_theme')).toBeNull();
  });

  it('cannot be confirmed without the typed word', () => {
    render(<ErrorBoundary><Bomb /></ErrorBoundary>);
    fireEvent.click(resetLink());
    fireEvent.change(screen.getByLabelText(/type reset/i), { target: { value: 'reset' } });
    const confirm = screen.getByRole('button', { name: /delete cache and reload/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });
});

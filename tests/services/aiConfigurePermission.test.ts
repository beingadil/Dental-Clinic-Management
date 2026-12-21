/**
 * AUTH-05 / 08-014: `ai:configure` is the authority over the machine-wide AI
 * provider keys and endpoint. It must be Super Admin only - not something a
 * built-in role gets from `prefs:edit`, and not something a custom role can be
 * granted by ticking it (same pin as users:manage / data:wipe).
 */
import { describe, it, expect } from 'vitest';
import {
  canManageSystem,
  DESTRUCTIVE_ACTIONS,
  ROLE_BASELINE,
  type SystemAction,
} from '../../src/services/permissions';
import type { UserProfile } from '../../src/types';

const user = (role: UserProfile['role'], permissions?: string[]): UserProfile => ({
  id: `u-${role}`, username: role, email: `${role}@x`, name: role, role, permissions,
});

describe('ai:configure authority', () => {
  it('is Super Admin only across the built-in roles', () => {
    const matrix: [UserProfile['role'], boolean][] = [
      ['Super Admin', true],
      ['Clinic Entry Manager', false],
      ['Audit Checker', false],
    ];
    for (const [role, expected] of matrix) {
      expect(canManageSystem(user(role), 'ai:configure' as SystemAction)).toBe(expected);
    }
  });

  it('cannot be granted to a non-Super-Admin even when ticked', () => {
    const custom = user('Audit Checker', [...ROLE_BASELINE['Audit Checker'], 'ai:configure']);
    expect(canManageSystem(custom, 'ai:configure')).toBe(false);
    expect(DESTRUCTIVE_ACTIONS.has('ai:configure')).toBe(true);
  });

  it('is in the Super Admin baseline and no other built-in baseline', () => {
    expect(ROLE_BASELINE['Super Admin']).toContain('ai:configure');
    expect(ROLE_BASELINE['Clinic Entry Manager']).not.toContain('ai:configure');
    expect(ROLE_BASELINE['Audit Checker']).not.toContain('ai:configure');
  });

  it('denies a missing user', () => {
    expect(canManageSystem(null, 'ai:configure')).toBe(false);
    expect(canManageSystem(undefined, 'ai:configure')).toBe(false);
  });
});

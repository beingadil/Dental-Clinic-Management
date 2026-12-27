import { describe, it, expect, beforeEach } from 'vitest';
import { isNativeWalEnabled, setNativeWalEnabled, NATIVE_WAL_FLAG_KEY } from '../../src/db/nativeWalFlag';

describe('nativeWalFlag (§2.1 gated rollout)', () => {
  beforeEach(() => {
    try { localStorage.removeItem(NATIVE_WAL_FLAG_KEY); } catch { /* node */ }
  });

  it('defaults to OFF (production-safe)', () => {
    try { localStorage.removeItem(NATIVE_WAL_FLAG_KEY); } catch { /* */ }
    expect(isNativeWalEnabled()).toBe(false);
  });

  it('enables via localStorage flag', () => {
    setNativeWalEnabled(true);
    expect(isNativeWalEnabled()).toBe(true);
  });

  it('disables via localStorage flag', () => {
    setNativeWalEnabled(true);
    setNativeWalEnabled(false);
    expect(isNativeWalEnabled()).toBe(false);
  });
});

/**
 * SHELL-02 remainder - the microphone follows the session lock (static scan).
 *
 * The lock is LockScreen's state and the mic is VoiceShell's, so the two are
 * joined by a same-document `dsw-session-lock` event plus the reload-safe
 * `dsw_locked` sessionStorage flag. Read as text like the other VoiceShell
 * contracts: the behaviour is a handful of lines inside a large component.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const shell = readFileSync(
  fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
  'utf8',
);

describe('the microphone follows the session lock (SHELL-02)', () => {
  it('initializes from the persisted flag and listens for the in-window signal', () => {
    expect(shell).toContain("sessionStorage.getItem('dsw_locked')");
    expect(shell).toContain("window.addEventListener('dsw-session-lock'");
  });

  it('stops every live capture path when the lock arrives', () => {
    const effectStart = shell.indexOf('if (!sessionLocked) return;');
    expect(effectStart).toBeGreaterThan(-1);
    const effectEnd = shell.indexOf('}, [sessionLocked]);', effectStart);
    expect(effectEnd).toBeGreaterThan(effectStart);
    const effect = shell.slice(effectStart, effectEnd);
    expect(effect).toContain('stopAlwaysOn()');
    expect(effect).toContain('recRef.current?.stop()');
    expect(effect).toContain('cloudStop.current?.()');
    expect(effect).toContain('cancelSpeech()');
  });

  it('stops a clip that is already being recorded, not just the mic stream', () => {
    const stopBlock = shell.slice(
      shell.indexOf('const stopAlwaysOn ='),
      shell.indexOf('const startAlwaysOn ='),
    );
    expect(stopBlock).toContain('vadHandleRef.current');
    expect(stopBlock).toMatch(/handle\.stop\(\)/);
  });

  it('arms always-on only while unlocked and gates the mic toggle', () => {
    expect(shell).toMatch(/const alwaysOnActive = [^\n]*!sessionLocked/);
    expect(shell).toMatch(/if \(open && userPreferences\?\.voice_always_listen && !sessionLocked\)/);
    const toggle = shell.slice(shell.indexOf('const toggle = useCallback(() =>'), shell.indexOf('/** Record one AI action'));
    expect(toggle).toContain('sessionLocked');
    const listen = shell.slice(shell.indexOf('const listen = () =>'), shell.indexOf('useEffect(() => {\n    if (!voiceEnabled || !user) return;'));
    expect(listen).toContain('sessionLocked');
  });

  it('drops a transcript that resolves after the lock', () => {
    const submit = shell.slice(shell.indexOf('const submit = async'), shell.indexOf('const submitTurn = async'));
    expect(submit).toContain('sessionLockedRef.current');
  });
});

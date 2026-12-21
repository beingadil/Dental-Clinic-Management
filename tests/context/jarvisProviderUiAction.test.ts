// @vitest-environment jsdom
/**
 * RB-20 / J-14 · the `jarvis-ui-action` payload validator.
 *
 * Rust is the emitter and already refuses unknown kinds, targets outside its
 * own allowlists, malformed form data and (except for its own stamped value)
 * a nonce mismatch. This half is the receiver's independent check: the
 * listener must not trust that the event it received came from that emitter,
 * because any webview script could emit one when the capability allows it.
 *
 * The validator is the whole decision - the provider only calls
 * `setCurrentView` / `fillJarvisForm` with what it returns - so these cases
 * are the listener's contract in testable form.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { validateJarvisUiAction } from '../../src/context/JarvisProvider';
import { NAV_VIEW_IDS } from '../../src/services/voiceRegistry';
import { registerJarvisForm, unregisterJarvisForm } from '../../src/services/jarvisForms';

const NONCE = 'a1b2c3d4e5f60718';

const navigate = (over: Record<string, unknown> = {}) => ({
  action: 'navigate',
  target: 'billing',
  data: null,
  nonce: NONCE,
  ...over,
});

const fill = (over: Record<string, unknown> = {}) => ({
  action: 'fill_form',
  target: 'case-detail-modal',
  data: { patientName: 'Ayesha', shade: ['A1', 'A2'] },
  nonce: NONCE,
  ...over,
});

afterEach(() => {
  unregisterJarvisForm('case-detail-modal');
});

describe('validateJarvisUiAction', () => {
  it('accepts a navigate event carrying the process nonce', () => {
    expect(validateJarvisUiAction(navigate(), NONCE)).toEqual({ action: 'navigate', target: 'billing' });
  });

  it('accepts every shell view id the registry can resolve', () => {
    for (const view of NAV_VIEW_IDS) {
      expect(validateJarvisUiAction(navigate({ target: view }), NONCE), view).toEqual({ action: 'navigate', target: view });
    }
  });

  it('ignores an event with a missing nonce', () => {
    const { nonce: _nonce, ...withoutNonce } = navigate();
    expect(validateJarvisUiAction(withoutNonce, NONCE)).toBeNull();
  });

  it('ignores an event with a wrong nonce', () => {
    expect(validateJarvisUiAction(navigate({ nonce: 'deadbeefdeadbeef' }), NONCE)).toBeNull();
  });

  it('ignores an event with a non-string nonce', () => {
    expect(validateJarvisUiAction(navigate({ nonce: 42 }), NONCE)).toBeNull();
  });

  it('ignores everything when no expected nonce was loaded (fail closed)', () => {
    expect(validateJarvisUiAction(navigate({ nonce: '' }), '')).toBeNull();
    expect(validateJarvisUiAction(navigate(), '')).toBeNull();
  });

  it('ignores an unknown action kind', () => {
    expect(validateJarvisUiAction(navigate({ action: 'run_shell' }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(navigate({ action: '' }), NONCE)).toBeNull();
  });

  it('ignores a navigate target outside the shell view allowlist', () => {
    expect(validateJarvisUiAction(navigate({ target: 'not-a-view' }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(navigate({ target: 'file:///C:/Windows' }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(navigate({ target: '' }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(navigate({ target: 7 }), NONCE)).toBeNull();
  });

  it('ignores a fill_form for a form that is not registered', () => {
    expect(validateJarvisUiAction(fill(), NONCE)).toBeNull();
  });

  it('accepts a fill_form for a registered form, including flat array values', () => {
    registerJarvisForm({ target: 'case-detail-modal', apply: () => {} });
    expect(validateJarvisUiAction(fill(), NONCE)).toEqual({
      action: 'fill_form',
      target: 'case-detail-modal',
      data: { patientName: 'Ayesha', shade: ['A1', 'A2'] },
    });
  });

  it('ignores fill_form data that is not a flat field map', () => {
    registerJarvisForm({ target: 'case-detail-modal', apply: () => {} });
    expect(validateJarvisUiAction(fill({ data: { patientName: { nested: 'no' } } }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(fill({ data: { shade: [{ nested: 'no' }] } }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(fill({ data: { patientName: undefined } }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(fill({ data: 'patientName=Ayesha' }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(fill({ data: ['Ayesha'] }), NONCE)).toBeNull();
    expect(validateJarvisUiAction(fill({ data: null }), NONCE)).toBeNull();
  });

  it('bounds how many fields one fill_form may carry', () => {
    registerJarvisForm({ target: 'case-detail-modal', apply: () => {} });
    const fields = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, i]));
    expect(validateJarvisUiAction(fill({ data: fields(32) }), NONCE)).not.toBeNull();
    expect(validateJarvisUiAction(fill({ data: fields(33) }), NONCE)).toBeNull();
  });

  it('ignores a payload that is not an object', () => {
    for (const payload of [null, undefined, 'navigate', 7, [navigate()]]) {
      expect(validateJarvisUiAction(payload, NONCE)).toBeNull();
    }
  });
});

/**
 * JarvisProvider — the Rust → UI bridge.
 *
 * Rust commands never touch the DOM. They emit `jarvis-ui-action` and this
 * component applies the action to React state (`navigate`, `fill_form`).
 *
 * The event is not trusted. Rust stamps every action it emits with a
 * per-process nonce (`jarvis_ui_action_nonce`) and refuses unknown kinds or
 * targets outside the UI allowlists before emitting; this side checks the
 * nonce again and re-checks the target against the same allowlists before
 * touching React state, then audits what it applied. The nonce is not the
 * boundary by itself — the webview's event-emit capability is (see
 * `capabilities/default.json`) — but together a blind
 * `emit('jarvis-ui-action', …)` from another script cannot drive the UI, even
 * if a capability ever regresses.
 *
 * That is its only responsibility. It used to own a second AI brain — its own
 * send-command path running the agentic loop, its own pending-confirmation state
 * and stub write callbacks that returned empty objects for every mutation.
 * Nothing ever called it (VoiceShell is the only assistant surface), so those
 * stubs could only ever resolve a write as if it had succeeded while doing
 * nothing. VoiceShell is now the single place AI intent is resolved and the
 * single place writes execute.
 */
import React, { useCallback, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useAppAuth, useAppUi } from './AppContext';
import { fillJarvisForm, jarvisFormTargets, type JarvisFormData } from '../services/jarvisForms';
import { isDesktop } from '../services/jarvisAi';
import { requestConfirmation } from '../services/voiceApprovals';
import { recordJarvisAction, jarvisDurableAuditRow } from '../services/jarvisAudit';
import { auditRepo } from '../db/repos';
import { NAV_VIEW_IDS } from '../services/voiceRegistry';

/** The event name Rust emits for a validated UI action. */
export const JARVIS_UI_ACTION_EVENT = 'jarvis-ui-action';
/** The IPC command that serves the per-process nonce. */
export const JARVIS_UI_ACTION_NONCE = 'jarvis_ui_action_nonce';
/** How many fields one `fill_form` may carry. Mirror of Rust `MAX_FORM_FIELDS`. */
export const MAX_UI_FORM_FIELDS = 32;

/** A payload that passed the nonce, kind, target and shape checks. */
export type ValidatedJarvisUiAction =
  | { action: 'navigate'; target: string }
  | { action: 'fill_form'; target: string; data: JarvisFormData };

/** What a form field may hold: a scalar, null, or a flat array of scalars. */
const isScalar = (value: unknown): boolean =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const isFormFieldValue = (value: unknown): boolean =>
  isScalar(value) || (Array.isArray(value) && value.every(isScalar));

/**
 * The listener's whole decision, pure so it can be tested without a DOM.
 *
 * Returns null (ignore the event) unless ALL of these hold:
 *   · an expected nonce was actually loaded, and the payload carries it;
 *   · `action` is one of the two kinds the bridge understands;
 *   · `navigate` targets a view id the shell can show (`NAV_VIEW_IDS`, the
 *     same canonical list the Rust emitter mirrors);
 *   · `fill_form` targets a form registered right now (`jarvisFormTargets`),
 *     with a flat field map of at most `MAX_UI_FORM_FIELDS` scalars.
 *
 * `allowedForms` is injectable for tests; the provider uses the live
 * registration list, because a form that is not open cannot be filled.
 */
export const validateJarvisUiAction = (
  payload: unknown,
  expectedNonce: string,
  allowedForms: readonly string[] = jarvisFormTargets(),
): ValidatedJarvisUiAction | null => {
  if (!expectedNonce) return null;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { action, target, data, nonce } = payload as Record<string, unknown>;
  if (typeof nonce !== 'string' || nonce !== expectedNonce) return null;
  if (typeof target !== 'string' || !target) return null;

  if (action === 'navigate') {
    if (!NAV_VIEW_IDS.includes(target)) return null;
    return { action, target };
  }

  if (action === 'fill_form') {
    if (!allowedForms.includes(target)) return null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const entries = Object.entries(data);
    if (entries.length > MAX_UI_FORM_FIELDS) return null;
    if (!entries.every(([, value]) => isFormFieldValue(value))) return null;
    return { action, target, data: data as JarvisFormData };
  }

  return null;
};

/** Apply a jarvis-ui-action event to React state. */
export function JarvisProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAppAuth();
  const { setCurrentView } = useAppUi();

  /**
   * Record one applied UI action: the live trail always, the durable
   * `audit_events` history for writes. A navigate is applied outright; a
   * fill only populates fields the operator must still submit, so it is
   * recorded as a proposal, never as a confirmed write.
   */
  const auditUiAction = useCallback((action: ValidatedJarvisUiAction) => {
    const risk = action.action === 'navigate' ? 'read' : 'write';
    const confirmed = action.action === 'navigate';
    const after = action.action === 'navigate'
      ? { view: action.target }
      : { fields: Object.keys(action.data) };
    recordJarvisAction({
      userId: user?.id ?? null,
      action: action.action,
      target: action.target,
      before: null,
      after,
      risk,
      confirmed,
    });
    if (risk === 'read') return;
    try {
      auditRepo.log(jarvisDurableAuditRow({
        actor: user?.name || 'Jarvis',
        action: action.action,
        target: action.target,
        before: null,
        after,
        risk: 'write',
        confirmed,
        outcome: 'applied',
      }));
    } catch {
      /* No database (boot, tests) or the row could not be appended: the live
         trail already holds it and the fill must not be lost over it. */
    }
  }, [user?.id, user?.name]);

  const applyUiAction = useCallback(
    (payload: unknown, expectedNonce: string) => {
      const action = validateJarvisUiAction(payload, expectedNonce);
      if (!action) return;
      auditUiAction(action);
      if (action.action === 'navigate') {
        setCurrentView(action.target);
        return;
      }
      const formTarget = action.target;
      const fields = action.data;
      /* Money fields never arrive silently from the model: the payment form
         goes to the shell's confirmation card with the exact values first.
         Every other form is reviewable by design — it only populates fields,
         and the operator's own submit button commits. */
      if (formTarget === 'record-transaction-modal') {
        const shown = Object.entries(fields)
          .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join('/') : String(value)}`)
          .join(', ');
        requestConfirmation({
          id: `ui-fill-${Date.now().toString(36)}`,
          summary: `Fill the payment form with ${shown || 'the requested values'}? Nothing saves until you press save.`,
          risk: 'write',
          cmd: { kind: 'fillForm', formTarget, formData: fields, amount: 0, clinicHint: '', method: 'bank' },
        });
        return;
      }
      fillJarvisForm(formTarget, fields);
    },
    [auditUiAction, setCurrentView],
  );

  // Listen for jarvis-ui-action Tauri events (Rust-side UI commands).
  //
  // Only inside the desktop shell. `listen` reaches for `__TAURI_INTERNALS__`
  // through its own channel setup, so calling it in a plain browser (the Vite
  // dev build, a jsdom test) throws `Cannot read properties of undefined
  // (reading 'transformCallback')` — unhandled, on every mount, before the app
  // has done anything. There is no Rust side to listen to there anyway.
  useEffect(() => {
    if (!isDesktop()) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      /* The nonce is fetched before subscribing. If the command is
         unavailable the listener still subscribes (so teardown stays normal)
         but the empty expected nonce makes the validator drop every payload:
         an action that cannot be authenticated is never applied. */
      let nonce = '';
      try {
        const served = await invoke<string>(JARVIS_UI_ACTION_NONCE);
        nonce = typeof served === 'string' ? served : '';
      } catch {
        nonce = '';
      }
      if (cancelled) return;
      try {
        const stop = await listen<unknown>(JARVIS_UI_ACTION_EVENT, (event) => {
          if (!cancelled) applyUiAction(event.payload, nonce);
        });
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        /* The IPC bridge is unavailable — the assistant still works without
           Rust-driven UI actions. */
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [applyUiAction]);

  return <>{children}</>;
}

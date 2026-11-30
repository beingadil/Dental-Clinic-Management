/**
 * JarvisProvider — the Rust → UI bridge.
 *
 * Rust commands never touch the DOM. They emit `jarvis-ui-action` and this
 * component applies the action to React state (`navigate`, `fill_form`).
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
import { listen } from '@tauri-apps/api/event';
import { useApp } from './AppContext';
import { fillJarvisForm, type JarvisFormData } from '../services/jarvisForms';

/** Apply a jarvis-ui-action event to React state. */
export function JarvisProvider({ children }: { children: React.ReactNode }) {
  const { setCurrentView } = useApp();

  const applyUiAction = useCallback(
    ({ action, target, data }: { action: string; target: string; data: unknown }) => {
      if (action === 'navigate') {
        setCurrentView(target);
      }
      if (action === 'fill_form') {
        fillJarvisForm(String(target || ''), (data as Record<string, JarvisFormData[string]>) || {});
      }
    },
    [setCurrentView],
  );

  // Listen for jarvis-ui-action Tauri events (Rust-side UI commands).
  useEffect(() => {
    let unsubscribed = false;
    let unlisten: (() => void) | null = null;
    (async () => {
      const stop = await listen<{ action: string; target: string; data: unknown }>('jarvis-ui-action', (event) => {
        if (!unsubscribed) applyUiAction(event.payload);
      });
      if (unsubscribed) stop();
      else unlisten = stop;
    })();
    return () => {
      unsubscribed = true;
      unlisten?.();
    };
  }, [applyUiAction]);

  return <>{children}</>;
}

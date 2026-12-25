import React from 'react';
import { Compass, LayoutDashboard } from 'lucide-react';

/**
 * What the main area shows when there is no view to show.
 *
 * `UnknownView` is a view id the shell does not know (a hallucinated
 * target, a stale saved view, a renamed id). It names the id and offers
 * one action that always makes sense.
 */
export const UnknownView: React.FC<{ view: string; onGoHome: () => void }> = ({ view, onGoHome }) => (
  <div
    role="alert"
    className="mx-auto flex max-w-md flex-col items-center gap-4 rounded-2xl border border-ds-line bg-ds-surface px-6 py-10 text-center"
  >
    <span className="grid h-12 w-12 place-items-center rounded-xl bg-ds-sunken text-ds-muted">
      <Compass className="h-6 w-6" aria-hidden="true" />
    </span>
    <div className="space-y-1">
      <h2 className="text-sm font-bold text-ds-ink">Unknown screen</h2>
      <p className="text-xs leading-relaxed text-ds-muted">
        There is no screen called <span className="font-mono font-semibold text-ds-body">{view}</span> in this
        version of the app. It may have been renamed, or the link that opened it is out of date.
      </p>
    </div>
    <button type="button" onClick={onGoHome} className="ds-glass-pill inline-flex items-center gap-2 px-3 py-1.5 text-xs font-bold cursor-pointer">
      <LayoutDashboard className="h-3.5 w-3.5" aria-hidden="true" />
      Go to dashboard
    </button>
  </div>
);

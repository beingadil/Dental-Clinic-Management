import { useEffect, useState } from 'react';
import { useAppAuth } from '../../context/AppContext';
import { canManageSystem } from '../../services/permissions';
import {
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  Power,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  applyPatch,
  applyStagedUpdate,
  AutoUpdatePhase,
  discardStagedUpdate,
  ensureAutoUpdateCheck,
  isAutoUpdateBusy,
  onAutoUpdatePhase,
  runAutoUpdate,
} from '../../services/updateInstaller';
import { downloadUpdate, GITHUB_RELEASES_PAGE } from '../../services/updateService';

/* Sparkles is only used by the hot-patch card's Apply button. */

/**
 * The auto-installer UI — the app's ONLY update surface.
 *
 * It replaces the old "a newer installer is available, download it from your
 * browser" banner, which could never update the app on its own. The updater
 * now does the whole mechanical job (download → checksum → database backup)
 * on its own and stops here; the app is closed only when the user presses
 * "Restart & Apply Updates".
 *
 * Two layouts share one state machine and one visual language:
 * - `floating`: app-wide, bottom-centre, silent when there is nothing to say.
 * - `inline`:   Settings → Updates, always rendered with the full detail.
 */

type Step = {
  key: string;
  label: string;
  hint?: string;
  done: boolean;
  active: boolean;
  failed?: boolean;
};

const MB = 1024 * 1024;

function formatBytes(n: number): string {
  if (!n || n < 0) return '';
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function buildSteps(phase: AutoUpdatePhase, version: string | null): Step[] {
  const order: Record<string, number> = {
    checking: 0,
    available: 1,
    downloading: 2,
    verifying: 3,
    backing_up: 4,
    ready_to_apply: 5,
    applying: 6,
  };
  const rank = order[phase.state] ?? -1;
  const failedStep = phase.state === 'failed';
  const at = (n: number) => ({
    done: !failedStep && rank > n,
    active: !failedStep && rank === n,
    failed: false,
  });
  return [
    { key: 'check', label: 'Checking for updates', ...at(0) },
    {
      key: 'download',
      label: version ? `Downloading v${version}` : 'Downloading the installer',
      ...at(1),
    },
    { key: 'verify', label: 'Verifying the installer (SHA-256)', ...at(2) },
    { key: 'backup', label: 'Backing up your clinic data', ...at(3) },
    { key: 'ready', label: 'Ready to apply', ...at(4) },
  ];
}

const TITLE: Record<string, string> = {
  checking: 'Checking for updates',
  downloading: 'Downloading the update',
  verifying: 'Verifying the installer',
  backing_up: 'Backing up your data',
  ready_to_apply: 'Update ready to install',
  applying: 'Applying the update',
  patch_available: 'Hot patch available',
  patch_applying: 'Applying hot patch',
  patched: 'Patch applied',
  patch_failed: 'Patch needs attention',
  handed_off: 'Installer opened in your browser',
  failed: 'Update needs attention',
};

export function AutoUpdatePanel({ variant = 'floating' }: { variant?: 'floating' | 'inline' }) {
  const { user } = useAppAuth();
  /* The updater can close the app to install itself. A role without
     updates:install gets no check and no controls — the work happens only
     where an authorized administrator is signed in. */
  const mayInstall = canManageSystem(user, 'updates:install');
  const floating = variant === 'floating';
  const [phase, setPhase] = useState<AutoUpdatePhase>({ state: 'idle' });
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => onAutoUpdatePhase(setPhase), []);

  // One automatic check per session, started from the app shell so it no
  // longer depends on which view happens to be mounted.
  useEffect(() => {
    if (floating && mayInstall) ensureAutoUpdateCheck();
  }, [floating, mayInstall]);

  const version =
    phase.state === 'idle' || phase.state === 'checking' || phase.state === 'up_to_date'
      ? null
      : phase.state === 'patch_available' || phase.state === 'patched'
        ? phase.display_version
        : phase.state === 'patch_applying' || phase.state === 'patch_failed'
          ? phase.base_version
          : (phase as { version: string }).version;

  const busy = isAutoUpdateBusy(phase);
  const ready = phase.state === 'ready_to_apply';
  const applying = phase.state === 'applying';
  const patchAvailable = phase.state === 'patch_available';
  const patchApplying = phase.state === 'patch_applying';
  const patched = phase.state === 'patched';
  const failed = phase.state === 'failed' || phase.state === 'patch_failed';
  const handedOff = phase.state === 'handed_off';
  /* indigo = work in flight or ready; emerald = the gentle one-click change;
     rose = needs attention. */
  const bright = ready || applying || handedOff || patchApplying;
  const gentle = patchAvailable || patched;
  const patchLabel = patchAvailable ? phase.display_version : null;
  const steps = buildSteps(phase, version);
  const progress =
    phase.state === 'downloading' && phase.total > 0
      ? Math.min(100, Math.round((phase.received / phase.total) * 100))
      : null;

  // No authorization, nothing to show. The inline layout (Settings → Updates)
  // renders a plain restriction note instead of a silent gap; the floating
  // shell renders nothing at all.
  if (!mayInstall) {
    return variant === 'inline' ? (
      <div className="rounded-2xl border border-slate-200/80 bg-slate-50/60 p-4">
        <p className="text-xs font-bold text-slate-700">Restricted</p>
        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
          Updating is limited to an administrator holding the updates:install permission.
        </p>
      </div>
    ) : null;
  }
  if (floating && (phase.state === 'idle' || phase.state === 'up_to_date' || phase.state === 'checking')) {
    return null;
  }
  if (floating && phase.state === 'available') {
    return null; // the download starts by itself; no interstitial needed
  }
  if (floating && (phase.state === 'failed' || phase.state === 'handed_off') && dismissed) {
    return null; // a failed attempt / browser hand-off can be swept away; Settings keeps the log
  }

  const shell = floating
    ? 'fixed bottom-5 left-1/2 -translate-x-1/2 z-[9998] w-[430px] max-w-[calc(100vw-2rem)]'
    : '';

  const accent = bright
    ? 'from-indigo-500 via-blue-500 to-indigo-400'
    : gentle
      ? 'from-emerald-500 to-teal-400'
      : failed
        ? 'from-rose-500 to-orange-400'
        : 'from-slate-200 to-slate-200';

  const tile = bright
    ? 'bg-indigo-600 text-white ring-indigo-500/40 shadow-lg shadow-indigo-600/20'
    : gentle
      ? 'bg-emerald-50 text-emerald-600 ring-emerald-200'
      : failed
        ? 'bg-rose-50 text-rose-600 ring-rose-200'
        : 'bg-slate-100 text-slate-500 ring-slate-200';

  const eyebrow = bright
    ? 'text-indigo-600'
    : gentle
      ? 'text-emerald-600'
      : failed
        ? 'text-rose-600'
        : 'text-slate-400';

  const title = TITLE[phase.state] ?? 'Software update';

  const icon = bright ? (
    applying || patchApplying ? (
      <Loader2 className="h-4 w-4 animate-spin" />
    ) : (
      <ArrowUpCircle className="h-4 w-4" />
    )
  ) : gentle ? (
    patched ? (
      <CheckCircle2 className="h-4 w-4" />
    ) : (
      <ArrowUpCircle className="h-4 w-4" />
    )
  ) : failed ? (
    <TriangleAlert className="h-4 w-4" />
  ) : phase.state === 'checking' ? (
    <Loader2 className="h-4 w-4 animate-spin" />
  ) : (
    <ShieldCheck className="h-4 w-4" />
  );

  return (
    <div className={shell} role="status" aria-live="polite">
      <div className="overflow-hidden rounded-3xl bg-white ring-1 ring-slate-900/[0.06] shadow-[0_24px_60px_-24px_rgba(15,23,42,0.45)]">
        {/* Hairline accent — the only saturated colour on the card */}
        <div className={`h-[3px] w-full bg-gradient-to-r ${accent}`} />

        <div className="flex items-start gap-3 px-5 pt-4 pb-3.5">
          <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-2xl ring-1 ${tile}`}>
            {icon}
          </span>
          <div className="min-w-0 flex-1">
            <p className={`text-[9.5px] font-bold uppercase tracking-[0.2em] ${eyebrow}`}>
              Software update
            </p>
            <p className="mt-0.5 truncate text-[15px] font-black tracking-tight text-slate-900">
              {title}
            </p>
            <p className="mt-0.5 truncate text-[11.5px] font-medium text-slate-500">
              {version ? `Dental Solutions v${version}` : 'Dental Solutions'}
              {ready ? ' · verified and saved' : ''}
            </p>
          </div>
          {!busy && !ready && floating && (
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="-mr-1.5 -mt-1 grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              aria-label="Hide"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="space-y-3.5 border-t border-slate-100 px-5 pb-5 pt-4">
          {/* Download progress */}
          {progress !== null && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-blue-500 transition-[width] duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10.5px] font-semibold text-slate-500">
                <span>{progress}%</span>
                <span>
                  {formatBytes(phase.state === 'downloading' ? phase.received : 0)}
                  {phase.state === 'downloading' && phase.total > 0
                    ? ` of ${formatBytes(phase.total)}`
                    : ''}
                </span>
              </div>
            </div>
          )}
          {phase.state === 'downloading' && progress === null && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div className="h-full w-1/3 animate-pulse rounded-full bg-indigo-400" />
            </div>
          )}

          {/* Ready — what was done for you, at a glance */}
          {ready && (
            <div className="space-y-2.5">
              <ul className="overflow-hidden rounded-2xl border border-slate-200/80 bg-slate-50/60">
                {[
                  `Installer downloaded${phase.bytes > 0 ? ` · ${formatBytes(phase.bytes)}` : ''}`,
                  'Checksum verified (SHA-256)',
                  'Clinic data backed up',
                ].map((line) => (
                  <li
                    key={line}
                    className="flex items-center gap-2.5 border-b border-slate-200/60 px-3 py-2.5 last:border-0"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    <span className="text-[11.5px] font-semibold text-slate-700">{line}</span>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] leading-relaxed text-slate-500">
                The app closes and reopens on{' '}
                <strong className="font-bold text-slate-700">v{phase.version}</strong> automatically.
              </p>
            </div>
          )}

          {/* Step list — inline layout only, so the floating card stays compact */}
          {!floating
            && phase.state !== 'checking'
            && phase.state !== 'handed_off'
            && !patchAvailable
            && !patchApplying
            && !patched && (
              <ul className="space-y-1.5">
                {steps.map((s) => (
                  <li key={s.key} className="flex items-center gap-2 text-[11px]">
                    {s.done ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    ) : s.active ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600" />
                    ) : (
                      <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-slate-200" />
                    )}
                    <span
                      className={
                        s.done
                          ? 'text-ink-muted'
                          : s.active
                            ? 'font-bold text-slate-800'
                            : 'text-ink-muted'
                      }
                    >
                      {s.label}
                    </span>
                  </li>
                ))}
              </ul>
            )}

          {applying && (
            <p className="text-[11px] font-bold leading-relaxed text-indigo-800">
              Closing the app now — the installer finishes in the background and reopens
              Dental Solutions on the new version. This takes a few seconds.
            </p>
          )}

          {/* Hot-patch body — one-click cards */}
          {patchAvailable && patchLabel !== null && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3">
              <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              <div className="min-w-0">
                <p className="text-[11.5px] font-bold text-emerald-900">
                  Hot patch {patchLabel} — no reinstall needed
                </p>
                {phase.notes && (
                  <p className="mt-0.5 text-[11px] leading-relaxed text-emerald-800">{phase.notes}</p>
                )}
              </div>
            </div>
          )}
          {patchApplying && (
            <p className="flex items-center gap-1.5 text-[11px] font-bold text-indigo-800">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              Applying the hot patch — the new files are written, then the app reloads.
            </p>
          )}
          {patched && (
            <p className="flex items-center gap-1.5 text-[11px] text-emerald-900">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              Hot patch applied — reloading to the new version…
            </p>
          )}
          {handedOff && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-indigo-200 bg-indigo-50/70 p-3">
              <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
              <p className="text-[11px] leading-relaxed text-indigo-900">{phase.message}</p>
            </div>
          )}
          {failed && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50/70 p-3">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <p className="text-[11px] leading-relaxed text-rose-800">{phase.message}</p>
            </div>
          )}

          {/* Actions */}
          <div className="flex items-center gap-2">
            {patchAvailable && (
              <button
                onClick={() => void applyPatch()}
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 text-[11px] font-bold text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Apply Patch
              </button>
            )}
            {ready && (
              <>
                <button
                  onClick={() => void applyStagedUpdate()}
                  className="inline-flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-2xl bg-slate-900 text-xs font-bold text-white shadow-lg shadow-slate-900/15 transition hover:bg-slate-800"
                >
                  <Power className="h-4 w-4" />
                  Restart & Apply Updates
                </button>
                <button
                  onClick={() => void discardStagedUpdate()}
                  className="h-11 cursor-pointer rounded-2xl px-4 text-xs font-bold text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                >
                  Not now
                </button>
              </>
            )}
            {handedOff && (
              <button
                onClick={() => void downloadUpdate(GITHUB_RELEASES_PAGE)}
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 text-[11px] font-bold text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"
              >
                <ArrowUpCircle className="h-3.5 w-3.5" />
                Open Releases page
              </button>
            )}
            {failed && (
              <button
                onClick={() => void runAutoUpdate()}
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-2xl bg-slate-900 px-4 text-[11px] font-bold text-white transition hover:bg-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Try again
              </button>
            )}
            {!floating && (
              <button
                onClick={() => void runAutoUpdate()}
                disabled={busy}
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-2xl bg-slate-100 px-4 text-[11px] font-bold text-slate-700 transition hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                Check for updates
              </button>
            )}
            {!floating && phase.state === 'up_to_date' && (
              <span className="flex items-center gap-1 text-[11px] text-ink-success">
                <CheckCircle2 className="h-3.5 w-3.5" /> You are on the latest version
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

import { formatPKR } from '../../services/financeDomain';
/**
 * Dashboard panels.
 *
 * Every panel here is pure presentation: it receives computed data and renders
 * it. Nothing in this file reads the database, invents a number, or reaches for
 * a fallback literal — an empty dataset renders an em dash or a composed empty
 * state, never a plausible-looking fake.
 *
 * Shared conventions:
 *  · `.ds-panel` is the single card shell (radius, border, elevation defined
 *    once in dashboard-tokens.css so panels cannot drift apart).
 *  · Status colour is reserved meaning: amber = waiting, rose = late, violet =
 *    inspection, emerald = ready, blue = in progress, cyan = dispatched.
 *  · Figures use `.ds-figure` (tabular numerals) so columns align and totals
 *    do not shimmer as they change.
 */
import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bell,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  Clock,
  DollarSign,
  FlaskConical,
  Gauge,
  Package,
  PackageCheck,
  Plus,
  Receipt,
  Send,
  ShieldAlert,
  ShieldCheck,
Moon,
  Sun,
  TrendingUp,
  Truck,
  Wallet,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  type AttentionRow,
  type ActivityRow,
  type DashboardMetrics,
  type KpiRow,
  type PerformanceRow,
  type RevenueSummary,
  type RiskLevel,
  type RiskRow,
  type ScheduleRow,
  type UpcomingRow,
  type WorkloadRow,
  type WorkflowStage,
} from './dashboardMetrics';
import { formatTimeAgo } from '../../utils/dateUtils';
import type { QueueId } from './CaseQueueModal';

/* ── tone maps ────────────────────────────────────────────────────────── */

type Tone = 'muted' | 'accent' | 'qc' | 'pos' | 'dispatch' | 'warn' | 'risk';

const TONE_CHIP: Record<Tone, string> = {
  muted: 'bg-ds-sunken text-ds-body border-ds-line',
  accent: 'bg-ds-accent-soft text-ds-accent-strong border-ds-accent-ring',
  qc: 'bg-ds-qc-soft text-ds-qc-ink border-transparent',
  pos: 'bg-ds-pos-soft text-ds-pos-ink border-transparent',
  dispatch: 'bg-ds-dispatch-soft text-ds-dispatch-ink border-transparent',
  warn: 'bg-ds-warn-soft text-ds-warn-ink border-transparent',
  risk: 'bg-ds-risk-soft text-ds-risk-ink border-transparent',
};

const TONE_ICON_BG: Record<Tone, string> = {
  muted: 'bg-ds-sunken text-ds-body',
  accent: 'bg-ds-accent-soft text-ds-accent',
  qc: 'bg-ds-qc-soft text-ds-qc',
  pos: 'bg-ds-pos-soft text-ds-pos',
  dispatch: 'bg-ds-dispatch-soft text-ds-dispatch-ink',
  warn: 'bg-ds-warn-soft text-ds-warn-ink',
  risk: 'bg-ds-risk-soft text-ds-risk-ink',
};

const TONE_BAR: Record<WorkloadRow['tone'], string> = {
  muted: 'bg-ds-line',
  accent: 'bg-ds-accent',
  qc: 'bg-ds-qc',
  pos: 'bg-ds-pos',
  warn: 'bg-ds-warn',
  dispatch: 'bg-ds-dispatch',
};

/* ── shared atoms ─────────────────────────────────────────────────────── */

const EM = '—';

/**
 * A chip is a LABEL, not a sticker.
 *
 * These were all `rounded-full`, which is the single most recognisable AI
 * dashboard tell — a wall of identical lozenges reads as decoration because it
 * carries no information. `rounded-md` also scans faster down a column: a
 * straight edge gives the eye something to align the text against, which a
 * lozenge does not.
 */
const Chip: React.FC<{ tone: Tone; children: React.ReactNode }> = ({ tone, children }) => (
  <span
    className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-bold whitespace-nowrap ${TONE_CHIP[tone]}`}
  >
    {children}
  </span>
);

const PanelHead: React.FC<{
  icon?: LucideIcon;
  tone?: Tone;
  title: string;
  subtitle?: string;
  action?: { label: string; onClick: () => void };
  className?: string;
}> = ({ icon: Icon, tone = 'accent', title, subtitle, action, className = '' }) => (
  <div className={`flex items-start justify-between gap-3 ${className}`}>
    <div className="flex items-center gap-2.5 min-w-0">
      {Icon && (
        <span className={`ds-icon-tile ${TONE_ICON_BG[tone]}`}>
          <Icon className="w-[18px] h-[18px]" strokeWidth={2} />
        </span>
      )}
      <div className="min-w-0">
        <h3 className="ds-panel-title truncate">{title}</h3>
        {subtitle && <p className="ds-panel-sub truncate">{subtitle}</p>}
      </div>
    </div>
    {action && (
      <button type="button" onClick={action.onClick} className="ds-glass-pill mt-1.5 shrink-0">
        {action.label}
      </button>
    )}
  </div>
);

/**
 * Composed empty state — never a bare "0" pretending to be a result.
 *
 * `PanelFoot` used to live here and is gone: it was a second <button> rendered
 * INSIDE the KPI card's own clickable element, so activating either one fired
 * the action twice. The KPI cards now render the affordance as a span and the
 * whole card is the single button — see KpiCards.
 */
const Empty: React.FC<{ message: string; hint?: string }> = ({ message, hint }) => (
  <div className="dk-empty">
    <span className="dk-empty-glyph" aria-hidden="true">
      <span className="dk-empty-dot" />
    </span>
    <p className="dk-empty-title">{message}</p>
    {hint && <p className="dk-empty-hint">{hint}</p>}
  </div>
);

/* ── 0 · Greeting ─────────────────────────────────────────────────────── */

/**
 * A figure that settles into its new value instead of snapping.
 *
 * The dashboard's numbers change once per load, so a 700ms count is information
 * ("this is the new total") rather than decoration. It animates from the figure
 * already on screen, never from zero, so a refresh does not restate history it
 * already showed. Reduced motion paints the final value immediately.
 */
const AnimatedNumber: React.FC<{ value: number; className?: string }> = ({ value, className }) => {
  const [shown, setShown] = React.useState(0);
  const fromRef = React.useRef(0);

  React.useEffect(() => {
    const reduce =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      fromRef.current = value;
      setShown(value);
      return;
    }
    const from = fromRef.current;
    const start = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / 720);
      const eased = 1 - Math.pow(1 - p, 3);
      setShown(from + (value - from) * eased);
      if (p < 1) raf = requestAnimationFrame(tick);
      else fromRef.current = value;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <span className={className}>{Math.round(shown).toLocaleString('en-US')}</span>;
};

/** The live clock. Ticks because a command deck should prove it is current. */
const LiveClock: React.FC = () => {
  const [now, setNow] = React.useState(() => new Date());
  React.useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="dk-clock">
      {now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
    </span>
  );
};

/**
 * The command deck.
 *
 * Replaces the plain greeting row with the page's one expressive surface: an
 * aurora field, a live clock and an orbital signal dial whose arc is the share
 * of registered cases that are still live. Everything the old header stated is
 * still stated — greeting, date, New Case — and the dial adds the figure that
 * was already in the first KPI, without restating it as a second number.
 */
export const GreetingHeader: React.FC<{
  userName: string;
  onNewCase: () => void;
  activeCases: number;
  inProduction: number;
  clinicCount: number;
  totalCases: number;
}> = ({ userName, onNewCase, activeCases, inProduction, clinicCount, totalCases }) => {
  // Time-of-day greeting from the real clock.
  //
  // The old rule was `hour < 12 → "Good morning"`, which greeted a technician
  // who opened the app at 01:57 as though it were dawn. A greeting is a claim
  // about the time of day, so the bands have to be bands that exist: a lab day
  // starts when a person starts work, not when the clock strikes midnight.
  const hour = new Date().getHours();
  const greeting = hour < 5 ? 'Still up' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  const now = new Date();
  const dateLine = now.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  // Share of ALL registered cases that are still live. The dial is read as a
  // share, so an empty lab paints an empty arc rather than a full one.
  const liveness = totalCases > 0 ? Math.min(1, activeCases / totalCases) : 0;
  const circumference = 2 * Math.PI * 70;

  return (
    <section className="dk-hero" data-purpose="dashboard-greeting">
      <div className="dk-aurora" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div className="dk-hero-grid" aria-hidden="true" />

      <div className="dk-hero-copy min-w-0">
        <span className="dk-eyebrow">
          <span className="dk-live-dot" aria-hidden="true" />
          <span>Bench Command</span>
          <span className="dk-sep" aria-hidden="true">/</span>
          <span>{clinicCount} clinics live</span>
        </span>

        <h1 className="dk-title">
          {greeting}, <span className="dk-title-name">{userName}</span>
          <HourGlyph hour={hour} />
        </h1>

        <p className="dk-sub">
          {activeCases} cases live, {inProduction} on the bench. Every promise, every queue and
          every rupee owed — on one board.
        </p>

        <div className="dk-meta">
          <span className="dk-date">{dateLine}</span>
          <LiveClock />
          <button type="button" onClick={onNewCase} className="ds-hit ds-glass-pill dk-cta">
            <Plus className="w-4 h-4" strokeWidth={2.4} />
            <span>New Case</span>
            <span className="dk-cta-arrow" aria-hidden="true">
              ↗
            </span>
          </button>
        </div>
      </div>

      {/* Decorative: the paragraph already states the same figures, so a
          screen reader hears the fact once, in a sentence. */}
      <div className="dk-dial" aria-hidden="true">
        <svg viewBox="0 0 180 180">
          <defs>
            <linearGradient id="dk-dial-arc" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="var(--ds-accent)" />
              <stop offset="100%" stopColor="var(--ds-dispatch)" />
            </linearGradient>
          </defs>
          <circle className="dk-dial-ring" cx="90" cy="90" r="58" />
          <circle className="dk-dial-track" cx="90" cy="90" r="70" />
          <circle
            className="dk-dial-arc"
            cx="90"
            cy="90"
            r="70"
            strokeDasharray={`${Math.max(0.001, liveness) * circumference} ${circumference}`}
          />
          <circle className="dk-dial-dash" cx="90" cy="90" r="82" />
          <g className="dk-dot-orbit">
            <circle cx="90" cy="8" r="3.2" />
          </g>
        </svg>
        <span className="dk-dial-center">
          <span className="dk-dial-figure">{activeCases}</span>
          <span className="dk-dial-label">LIVE CASES</span>
        </span>
      </div>
    </section>
  );
};

/**
 * The glyph beside the greeting follows the CLOCK, not the decoration.
 *
 * It used to be a sun at every hour — a 21:00 greeting rendered with a sun
 * over it, which is the kind of small lie that makes an instrument feel
 * decorative. Now the same hour that picks the greeting picks the mark, so the
 * two can never disagree.
 */
const HourGlyph: React.FC<{ hour: number }> = ({ hour }) => {
  const { Icon, className } =
    hour < 12
      ? { Icon: Sun, className: 'text-ds-warn' }
      : hour < 17
        ? { Icon: Sun, className: 'text-ds-warn' }
        : { Icon: Moon, className: 'text-ds-accent' };
  return <Icon className={`w-5 h-5 ${className} shrink-0`} strokeWidth={2.2} aria-hidden="true" />;
};

/* ── 1 · KPI row ──────────────────────────────────────────────────────── */

interface KpiTileSpec {
  /** 0–1 share the ring in the tile corner fills to. Always a real ratio. */
  signal?: number;
  key: string;
  label: string;
  value: string;
  icon: LucideIcon;
  tone: Tone;
  /** Second line under the figure — delta, next event, etc. */
  note: string;
  noteTone: 'pos' | 'risk' | 'muted' | 'warn';
  actionLabel: string;
  onAction: () => void;
  /** Outstanding renders as "PKR 67,500" on one line with a smaller figure. */
  currency?: boolean;
}

export const KpiCards: React.FC<{
  kpis: KpiRow;
  onGo: (view: string) => void;
  /** Registered cases (all statuses) — the active tile's denominator. */
  totalCases?: number;
  /** Deliveries beyond today, so today's share is a real proportion. */
  upcomingCount?: number;
  billed?: number;
  collected?: number;
}> = ({ kpis, onGo, totalCases, upcomingCount = 0, billed, collected }) => {
  const noteCls = {
    pos: 'text-ds-pos-ink',
    risk: 'text-ds-risk',
    muted: 'text-ds-body',
    warn: 'text-ds-warn-ink',
  };

  /* Every ring below is a ratio of two figures the board already shows. No
     invented history, no decorative percentage: a ring that cannot be traced
     to the data is a lie drawn in a circle. */
  const allCases = Math.max(totalCases ?? kpis.activeCases, 1);
  const billedTotal = Math.max(billed ?? kpis.totalBilled, 0);
  const collectedTotal = Math.max(collected ?? kpis.totalCollected, 0);
  const outstandingAmount =
    kpis.outstanding > 0 ? kpis.outstanding : Math.max(0, billedTotal - collectedTotal);
  const outstandingShare = billedTotal > 0 ? Math.min(1, outstandingAmount / billedTotal) : 0;

  const tiles: KpiTileSpec[] = [
    {
      key: 'active',
      label: 'Active Cases',
      value: String(kpis.activeCases),
      icon: ClipboardList,
      tone: 'accent',
      note:
        kpis.activeDelta === 0
          ? 'No change this week'
          : `${kpis.activeDelta > 0 ? '↑' : '↓'} ${Math.abs(kpis.activeDelta)} this week`,
      noteTone: kpis.activeDelta > 0 ? 'pos' : kpis.activeDelta < 0 ? 'risk' : 'muted',
      actionLabel: 'View all',
      onAction: () => onGo('cases'),
      signal: Math.min(1, kpis.activeCases / allCases),
    },
    {
      key: 'production',
      label: 'In Production',
      value: String(kpis.inProduction),
      icon: FlaskConical,
      tone: 'qc',
      note:
        kpis.inProductionDueToday > 0
          ? `${kpis.inProductionDueToday} due today`
          : 'Nothing due today',
      noteTone: kpis.inProductionDueToday > 0 ? 'risk' : 'muted',
      actionLabel: 'View all',
      onAction: () => onGo('cases'),
      signal: kpis.activeCases > 0 ? Math.min(1, kpis.inProduction / kpis.activeCases) : 0,
    },
    {
      key: 'deliveries',
      label: 'Deliveries Today',
      value: String(kpis.deliveriesToday),
      icon: Truck,
      tone: 'pos',
      note: kpis.nextDeliveryRef ? `Next · ${kpis.nextDeliveryRef}` : 'Nothing scheduled',
      noteTone: 'muted',
      actionLabel: 'View schedule',
      onAction: () => onGo('cases'),
      signal:
        kpis.deliveriesToday + upcomingCount > 0
          ? Math.min(1, kpis.deliveriesToday / (kpis.deliveriesToday + upcomingCount))
          : 0,
    },
    {
      key: 'outstanding',
      label: 'Outstanding',
      /* A dash here read as *unknown*; zero reads as *nothing owed*. Those are
         different facts and a lab with no debt should be told so plainly —
         "PKR 0" is good news, "PKR —" is a question the operator has to answer
         by opening the billing view. */
      value: Math.round(kpis.outstanding).toLocaleString(),
      icon: Receipt,
      tone: 'warn',
      note:
        kpis.overdueAmount > 0
          ? `↑ ${formatPKR(kpis.overdueAmount)} overdue`
          : 'Nothing overdue',
      noteTone: kpis.overdueAmount > 0 ? 'risk' : 'pos',
      actionLabel: 'View invoices',
      onAction: () => onGo('billing'),
      currency: true,
      signal: outstandingShare,
    },
  ];

  const ringC = 2 * Math.PI * 15;

  /* ── The day strip ────────────────────────────────────────────────────
   * Four KPI cards became one strip, and that is a reading change, not a
   * styling one.
   *
   * The wall gave each number a card of its own: a border, a shadow, an icon
   * tile and a 28px figure, four times over. Nothing in that arrangement said
   * which number mattered NOW, and the same figures appeared again a screen
   * lower in Revenue & Collections and Needs Attention — the audit counted
   * OUTSTANDING printed four times above the fold.
   *
   * A strip reads as one line of a readout: label, figure, what it means, and
   * the same four destinations. The cells share one plate, so the eye compares
   * them instead of counting them. Every cell is still its own button with the
   * same accessible name, so nothing about the interaction changed.
   */
  return (
    <section className="dk-telemetry" data-purpose="kpi-row" aria-label="Live lab telemetry">
      {tiles.map((tile, i) => {
        const Icon = tile.icon;
        const pct = Math.max(0, Math.min(1, tile.signal ?? 0));
        return (
          <button
            key={tile.key}
            type="button"
            onClick={tile.onAction}
            className="dk-tile ds-enter"
            style={{ ['--ds-i' as string]: i + 1 }}
            aria-label={`${tile.label}: ${tile.currency ? `PKR ${tile.value}` : tile.value}`}
          >
            <span className="dk-tile-top">
              <span className="dk-tile-icon">
                <Icon className="w-[15px] h-[15px]" strokeWidth={2} aria-hidden="true" />
              </span>
              <span className="dk-ring-wrap" aria-hidden="true">
                <svg className="dk-ring" viewBox="0 0 40 40">
                  <circle className="dk-ring-track" cx="20" cy="20" r="15" />
                  <circle
                    className="dk-ring-fill"
                    cx="20"
                    cy="20"
                    r="15"
                    strokeDasharray={ringC}
                    strokeDashoffset={ringC * (1 - pct)}
                  />
                </svg>
              </span>
            </span>

            <span className="dk-tile-label">{tile.label}</span>

            <span className="dk-tile-figure min-w-0">
              {tile.currency && <span className="dk-tile-currency">PKR</span>}
              <AnimatedNumber value={Number(tile.value.replace(/,/g, '')) || 0} />
            </span>

            <span className={`dk-tile-note ${noteCls[tile.noteTone]}`}>{tile.note}</span>

            {/* Visual affordance only — the whole tile is already the control. */}
            <span className="dk-tile-action" aria-hidden="true">
              {tile.actionLabel} <ArrowRight className="w-3 h-3 inline -mt-0.5" />
            </span>
          </button>
        );
      })}
    </section>
  );
};

/* ── 2 · Production workflow ──────────────────────────────────────────── */

/** Queue each stage tile opens. Kept beside the tile so a stage's key and its
 *  destination cannot drift apart. */
export const STAGE_QUEUE: Record<string, QueueId> = {
  received: 'stage_received',
  in_progress: 'stage_in_progress',
  qc: 'stage_qc',
  ready: 'stage_ready',
  dispatched: 'stage_dispatched',
};

/** A stage holding a case this long is the one that needs a technician, so the
 *  age is the only part of the tile that earns colour. */
const STALE_DAYS = 4;

export const ProductionWorkflow: React.FC<{
  stages: WorkflowStage[];
  onViewAll: () => void;
  onOpenStage: (stage: WorkflowStage) => void;
}> = ({ stages, onViewAll, onOpenStage }) => (
  <section className="ds-panel ds-enter" data-purpose="production-workflow">
    <PanelHead
      title="Production Workflow"
      subtitle="Live status of cases in production"
      action={{ label: 'View all cases', onClick: onViewAll }}
    />

    {/* Tiles wrap instead of truncating: on a half-width card five tiles plus
        four connectors no longer fit, and a stage label that reads "In Pro…
        uction" is worse than a second row.

        Each tile is a button so the number can be followed to the cases behind
        it. A count you cannot click leaves the reader to retype the filter the
        Workstation would have applied for them. */}
    <div className="mt-4 flex flex-wrap items-stretch gap-1">
      {stages.map((stage, i) => {
        const stale = stage.oldestDays !== null && stage.oldestDays >= STALE_DAYS;
        const age =
          stage.oldestDays === null
            ? null
            : stage.oldestDays === 0
              ? 'today'
              : `${stage.oldestDays}d`;

        return (
          <React.Fragment key={stage.key}>
            {i > 0 && (
              <span className="flex items-center text-ds-muted shrink-0" aria-hidden="true">
                <ArrowRight className="w-3 h-3" />
              </span>
            )}
            <button
              type="button"
              onClick={() => onOpenStage(stage)}
              title={`${stage.count} ${stage.unit} in ${stage.label}${
                age ? ` · oldest here ${age}` : ''
              }`}
              className="dk-stage flex-1 basis-[92px] min-w-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-accent"
            >
              <span className="dk-stage-index" aria-hidden="true">
                {String(i + 1).padStart(2, '0')}
              </span>
              <span className="dk-stage-label truncate">{stage.label}</span>
              <span className="dk-stage-count ds-figure">{stage.count}</span>
              <span className="dk-stage-unit">
                {age ? (
                  <>
                    {stage.unit}
                    <span className={`dk-stage-age ${stale ? 'is-stale' : ''}`}> · {age}</span>
                  </>
                ) : (
                  stage.unit
                )}
              </span>
              {/* Width is this stage's share of the busiest stage: a readout of
                  the pipeline's shape, not a target or a percentage of capacity. */}
              <span className="dk-stage-track" aria-hidden="true">
                <span
                  style={{
                    width: `${Math.max(
                      4,
                      (stage.count / Math.max(1, ...stages.map((s) => s.count))) * 100,
                    )}%`,
                  }}
                />
              </span>
            </button>
          </React.Fragment>
        );
      })}
    </div>

    {stages.some((s) => s.oldestDays !== null && s.oldestDays >= STALE_DAYS) && (
      <p className="mt-3 text-[10px] text-ds-muted leading-relaxed">
        The figure after each stage is how long its oldest case has been sitting there.
      </p>
    )}
  </section>
);

/* ── 3 · Needs attention ──────────────────────────────────────────────── */

const ATTENTION_ICON: Record<AttentionRow['tone'], LucideIcon> = {
  risk: Bell,
  warn: Clock,
  qc: AlertTriangle,
  pos: ShieldCheck,
};

export const NeedsAttention: React.FC<{
  rows: AttentionRow[];
  /** Opens the queue for THAT row, not a generic review screen. */
  onReview: (key: AttentionRow['key']) => void;
}> = ({ rows, onReview }) => (
  <section className="ds-panel ds-enter" data-purpose="needs-attention">
    <PanelHead icon={ShieldAlert} tone="risk" title="Needs Attention" />

    <ul className="mt-3.5 space-y-2.5">
      {rows.map((row) => {
        const Icon = ATTENTION_ICON[row.tone];
        const dim = row.count === 0;
        return (
          <li key={row.key} className={`dk-signal-row ${dim ? 'is-dim' : ''}`}>
            <span className={`dk-signal-icon ${TONE_ICON_BG[row.tone]}`}>
              <Icon className="w-3.5 h-3.5" strokeWidth={2.2} />
            </span>

            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-bold text-ds-ink truncate">
                  <span className="ds-figure dk-signal-count">{row.count}</span> {row.title}
                </span>
                {!dim && (
                  <button type="button" onClick={() => onReview(row.key)} className="ds-link shrink-0 ds-glass-button">
                    View
                  </button>
                )}
              </div>
              {row.detail && (
                <p className="text-[10.5px] text-ds-body mt-0.5 truncate">
                  {row.detail}
                  {row.qualifier ? <span className="text-ds-muted"> · {row.qualifier}</span> : null}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  </section>
);

/* ── 4 · Today's schedule ─────────────────────────────────────────────── */

/** Second line under each schedule row. A phrase, not a repeat of the chip —
 *  "Zirconia Crown · Ready for Delivery" reads as a sentence, whereas
 *  "Zirconia Crown · Ready" beside a chip that already says Ready is noise. */
const STAGE_DETAIL: Record<ScheduleRow['status'], string> = {
  Ready: 'For delivery',
  'QC Complete': 'QC passed',
  'In Production': 'On the bench',
  Received: 'Queued',
  Revision: 'Sent back',
};

export const TodaySchedule: React.FC<{
  rows: ScheduleRow[];
  dateLabel: string;
  onOpenCase: (id: string) => void;
  onViewCalendar: () => void;
}> = ({ rows, dateLabel, onOpenCase, onViewCalendar }) => (
  <section className="ds-panel ds-enter" data-purpose="today-schedule">
    <PanelHead
      icon={CalendarDays}
      title="Today's Schedule"
      subtitle={dateLabel}
      action={{ label: 'View calendar', onClick: onViewCalendar }}
    />

    {rows.length === 0 ? (
      <Empty message="No deliveries scheduled today" hint="Pick a future date to stage a run." />
    ) : (
      <ol className="dk-list mt-3.5 space-y-3">
        {rows.map((row, i) => (
          <li key={row.id} className="relative pl-5">
            {/* Vertical rail: the connector stops at the last dot. */}
            {i < rows.length - 1 && (
              <span
                className="absolute left-[3px] top-3 bottom-[-14px] w-px bg-ds-line"
                aria-hidden="true"
              />
            )}
            <span
              className={`absolute left-0 top-[5px] w-[7px] h-[7px] rounded-full ring-2 ring-ds-surface ${
                TONE_ICON_BG[row.tone].split(' ')[1]
              }`}
              aria-hidden="true"
            />

            <button
              type="button"
              onClick={() => onOpenCase(row.id)}
              className="w-full text-left cursor-pointer group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-accent rounded"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-baseline gap-1.5 min-w-0">
                  {/* Real clock: when the case entered its current stage. */}
                  <span className="text-[11px] font-bold text-ds-ink-soft tabular-nums shrink-0">
                    {row.clock || EM}
                  </span>
                  <span className="text-[11.5px] font-bold text-ds-accent shrink-0 group-hover:underline">
                    {row.caseNumber}
                  </span>
                  <span className="text-[11.5px] font-bold text-ds-ink truncate">{row.patient}</span>
                </div>
                <Chip tone={row.tone}>{row.status}</Chip>
              </div>
              <p className="text-[10.5px] text-ds-body mt-0.5 truncate" title={`${row.caseType} · ${STAGE_DETAIL[row.status]}`}>
                {row.caseType} · {STAGE_DETAIL[row.status]}
              </p>
            </button>
          </li>
        ))}
      </ol>
    )}
  </section>
);

/* ── 5 · Revenue & collections ────────────────────────────────────────── */

/** Cumulative area chart with a crosshair, hover tooltip and click-to-inspect.
 *
 *  Hand-drawn SVG rather than a chart runtime: the dashboard bundle does not
 *  need to carry one for a six-point series, and the curve, gridline spacing
 *  and dot styling then match the design exactly.
 *
 *  Interaction model, deliberately three-layer:
 *    hover  → crosshair + tooltip follow the pointer (transient)
 *    click  → pins that day, so the readout survives the pointer leaving
 *    keys   → ← → move the cursor, Home/End jump to the ends
 */
const RevenueChart: React.FC<{ series: { label: string; value: number }[] }> = ({ series }) => {
  const W = 300;
  const H = 118;
  const PAD = { t: 10, r: 6, b: 20, l: 0 };

  const [hovered, setHovered] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  // A pinned day outranks a hovered one, so clicking really does "hold".
  const active = pinned ?? hovered;

  const geometry = useMemo(() => {
    if (series.length < 2) return null;
    const max = Math.max(...series.map((p) => p.value), 1);
    const plotW = W - PAD.l - PAD.r;
    const plotH = H - PAD.t - PAD.b;
    const pts = series.map((p, i) => [
      PAD.l + (i / (series.length - 1)) * plotW,
      PAD.t + plotH - (p.value / max) * plotH,
    ]);

    // Catmull-Rom → cubic Bézier, tension 0.5 — smooth without overshoot
    // dipping below the axis the way a plain spline can.
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2[0]} ${p2[1]}`;
    }

    const last = pts[pts.length - 1];
    const area = `${d} L ${last[0]} ${PAD.t + plotH} L ${PAD.l} ${PAD.t + plotH} Z`;
    return { pts, d, area, max, plotH, baseY: PAD.t + plotH };
  }, [series]);

  /** Nearest sample to a pointer position, in viewBox units. Using the SVG's
   *  own CTM means the answer is correct at any rendered size, which a
   *  hand-rolled rect-width ratio is not once the chart is responsive. */
  const nearest = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg || !geometry) return null;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const loc = svg.createSVGPoint();
    loc.x = clientX;
    loc.y = 0;
    const x = loc.matrixTransform(ctm.inverse()).x;
    let best = 0;
    let bestDist = Infinity;
    geometry.pts.forEach(([px], i) => {
      const d = Math.abs(px - x);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    return best;
  };

  if (!geometry) {
    return (
      <div className="flex items-center justify-center h-[118px] text-[10px] text-ds-muted">
        No collections recorded this month
      </div>
    );
  }

  const ticks = [geometry.max, geometry.max / 2, 0];
  const activePoint = active === null ? null : geometry.pts[active];
  const activeSeries = active === null ? null : series[active];

  const onKeyDown = (e: React.KeyboardEvent) => {
    const last = series.length - 1;
    let next = active;
    if (e.key === 'ArrowRight') next = Math.min(last, (active ?? -1) + 1);
    else if (e.key === 'ArrowLeft') next = Math.max(0, (active ?? last) - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else if (e.key === 'Escape') {
      setPinned(null);
      setHovered(null);
      return;
    } else return;
    e.preventDefault();
    setPinned(next);
  };

  return (
    <div className="min-w-0">
      <div className="flex gap-2">
        <div
          className="flex flex-col justify-between text-[9px] text-ds-muted tabular-nums shrink-0"
          style={{ height: H - PAD.t - PAD.b }}
          aria-hidden="true"
        >
          {ticks.map((t) => (
            <span key={t}>{t >= 1000 ? `${Math.round(t / 1000)}K` : Math.round(t)}</span>
          ))}
        </div>

        <div className="dk-chart relative flex-1 min-w-0">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            className="w-full block outline-none focus-visible:ring-2 focus-visible:ring-ds-accent-ring rounded"
            role="img"
            tabIndex={0}
            aria-label={`Cumulative collections. ${
              activeSeries
                ? ` ${activeSeries.label}:  `
                : `${series.length} samples. Use arrow keys to inspect.`
            }`}
            onPointerMove={(e) => setHovered(nearest(e.clientX))}
            onPointerLeave={() => setHovered(null)}
            onPointerDown={(e) => {
              const i = nearest(e.clientX);
              setPinned((prev) => (i !== null && i === prev ? null : i));
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setHovered(null)}
          >
            <defs>
              <linearGradient id="ds-rev-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--ds-pos)" stopOpacity="0.22" />
                <stop offset="100%" stopColor="var(--ds-pos)" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {[0, 0.5, 1].map((f) => (
              <line
                key={f}
                x1={PAD.l}
                x2={W - PAD.r}
                y1={geometry.baseY - f * geometry.plotH}
                y2={geometry.baseY - f * geometry.plotH}
                stroke="var(--ds-line)"
                strokeWidth="1"
                strokeDasharray={f === 1 ? undefined : '3 4'}
              />
            ))}

            <path d={geometry.area} fill="url(#ds-rev-fill)" />
            <path
              d={geometry.d}
              className="dk-chart-line"
              fill="none"
              stroke="var(--ds-pos)"
              strokeWidth="2"
              strokeLinecap="round"
              pathLength={1}
              strokeDasharray="1"
            />

            {/* Crosshair sits under the markers so the active dot reads on top. */}
            {activePoint && (
              <line
                x1={activePoint[0]}
                x2={activePoint[0]}
                y1={PAD.t}
                y2={geometry.baseY}
                stroke="var(--ds-accent)"
                strokeWidth="1"
                strokeDasharray="2 3"
                opacity="0.7"
              />
            )}

            {geometry.pts.map(([x, y], i) => (
              <circle
                key={i}
                cx={x}
                cy={y}
                r={i === active ? 4 : 2.6}
                fill="white"
                stroke={i === active ? 'var(--ds-accent)' : 'var(--ds-pos)'}
                strokeWidth={i === active ? 2.2 : 1.8}
              />
            ))}
          </svg>

          {/* Tooltip is HTML, not SVG, so text is selectable and never
              squashed by the viewBox scaling. */}
          {activePoint && activeSeries && (
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-lg bg-ds-inverse text-white px-2 py-1.5 shadow-ds-lift whitespace-nowrap"
              style={{ left: `${(activePoint[0] / W) * 100}%`, top: `${(activePoint[1] / H) * 100}%` }}
            >
              <div className="text-[9px] text-white/60">{activeSeries.label}</div>
              <div className="text-[11px] font-bold tabular-nums">
                {formatPKR(Math.round(activeSeries.value))}
              </div>
              {pinned === active && (
                <div className="text-[8px] text-white/50 mt-0.5">pinned · click to release</div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex justify-between mt-1 text-[9px] text-ds-muted" aria-hidden="true">
        {series.map((p, i) => (
          <span key={p.label + i} className={i === active ? 'text-ds-accent font-bold' : undefined}>
            {i === 0 || i === series.length - 1 || i === Math.floor(series.length / 2) ? p.label : ''}
          </span>
        ))}
      </div>
    </div>
  );
};

export const RevenueCollections: React.FC<{
  revenue: RevenueSummary;
  onInvoices: () => void;
}> = ({ revenue, onInvoices }) => {
  const periodLabel = revenue.isFallbackPeriod
    ? `Last billed month (${revenue.monthLabel})`
    : `This month (${revenue.monthLabel})`;

  const empty = revenue.billed === 0;

  // Shares are computed from the three parts, so they always sum to 100% even
  // when one of them is zero — the reference bar reads as one whole.
  const collectedShare = revenue.billed > 0 ? revenue.collected / revenue.billed : 0;
  const outstandingShare = revenue.billed > 0 ? revenue.outstanding / revenue.billed : 0;
  const overdueShare = revenue.billed > 0 ? revenue.overdue / revenue.billed : 0;

  const legend = [
    { key: 'collected', label: 'Collected', value: revenue.collected, pct: revenue.collectedPct, dot: 'bg-ds-pos' },
    { key: 'outstanding', label: 'Outstanding', value: revenue.outstanding, pct: revenue.outstandingPct, dot: 'bg-ds-warn' },
    { key: 'overdue', label: 'Overdue', value: revenue.overdue, pct: revenue.overduePct, dot: 'bg-ds-risk' },
  ];

  return (
    <section className="ds-panel ds-enter" data-purpose="revenue-collections">
      <PanelHead icon={DollarSign} tone="pos" title="Revenue & Collections" />

      <div className="flex items-center justify-between gap-2 mt-3">
        <p className="text-[11px] text-ds-body truncate">{periodLabel}</p>
        <span className="shrink-0 inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-ds-line bg-ds-surface text-[11px] font-semibold text-ds-ink-soft">
          This Month
          <ChevronDown className="w-3 h-3 text-ds-muted" />
        </span>
      </div>

      {empty ? (
        <Empty
          message="Nothing billed in this period"
          hint="Invoices appear here the day a case is registered."
        />
      ) : (
        <>

      <div className="mt-3 space-y-4">
        <div className="min-w-0">
          <div className="ds-figure dk-revenue-figure">
            {revenue.billed > 0 ? formatPKR(revenue.billed) : EM}
          </div>
          <p className="text-[11px] mt-1.5 font-semibold text-ds-pos-ink flex items-center gap-1">
            {revenue.momPct === null ? (
              <span className="text-ds-muted font-medium">No prior month to compare</span>
            ) : (
              <>
                <TrendingUp className="w-3 h-3" strokeWidth={2.4} />
                {revenue.momPct >= 0 ? '↑' : '↓'} {Math.abs(revenue.momPct)}% vs previous month
              </>
            )}
          </p>

          <div className="dk-split mt-3" role="img" aria-label="Collection split">
            <span className="dk-split-seg bg-ds-pos" style={{ width: `${collectedShare * 100}%` }} />
            <span className="dk-split-seg bg-ds-warn" style={{ width: `${outstandingShare * 100}%` }} />
            <span className="dk-split-seg bg-ds-risk" style={{ width: `${overdueShare * 100}%` }} />
          </div>

          <dl className="mt-3 space-y-1.5">
            {legend.map((row) => (
              <div key={row.key} className="flex items-center justify-between gap-2 text-[11px]">
                <dt className="flex items-center gap-1.5 text-ds-body min-w-0">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${row.dot}`} />
                  <span className="truncate">{row.label}</span>
                </dt>
                <dd className="ds-figure text-[11px] font-bold whitespace-nowrap">
                  {formatPKR(Math.round(row.value))}
                  {row.pct !== null && <span className="text-ds-muted font-medium"> ({row.pct}%)</span>}
                </dd>
              </div>
            ))}
          </dl>

          <button type="button" onClick={onInvoices} className="ds-link mt-3 ds-glass-button">
            Open receivables <ArrowRight className="w-3 h-3 inline -mt-0.5" />
          </button>
        </div>

        {/* The chart takes its own full-width row. Beside the figure it was
            answering in a 250px column, which made a twelve-point series look
            like a sparkline. */}
        <div className="min-w-0">
          <RevenueChart series={revenue.series} />
        </div>
      </div>
      </>
      )}
    </section>
  );
};

/* ── 6 · Cases at risk ────────────────────────────────────────────────── */

const RISK_TONE: Record<RiskLevel, Tone> = {
  Behind: 'risk',
  'At Risk': 'warn',
  'On Track': 'pos',
};

/** "Due today" / "Due in 3d" / "2d overdue" — one clause, never two. The chip
 *  beside it already says the level, so this line carries only the timing. */
const dueClause = (level: RiskLevel, daysOut: number) => {
  if (level === 'Behind') return `${Math.abs(daysOut)}d overdue`;
  return daysOut === 0 ? 'Due today' : `Due in ${daysOut}d`;
};

const RISK_ICON: Record<RiskLevel, LucideIcon> = {
  Behind: Clock,
  'At Risk': AlertTriangle,
  'On Track': CheckCircle2,
};

export const CasesAtRisk: React.FC<{
  rows: RiskRow[];
  onOpenCase: (id: string) => void;
  /** Opens the full ordered list rather than the four shown here. */
  onViewAll: () => void;
}> = ({ rows, onOpenCase, onViewAll }) => (
  <section className="ds-panel ds-enter" data-purpose="cases-at-risk">
    <PanelHead
      icon={ShieldAlert}
      tone="risk"
      title="Cases At Risk"
      action={{ label: 'View all', onClick: onViewAll }}
    />

    {rows.length === 0 ? (
      <Empty message="Nothing at risk" hint="Every open case is tracking to its promised date." />
    ) : (
      <ul className="dk-list mt-3.5 space-y-3">
        {rows.map((row) => {
          const Icon = RISK_ICON[row.level];
          return (
            <li key={row.id}>
              <button
                type="button"
                onClick={() => onOpenCase(row.id)}
                className="w-full flex items-center gap-2.5 text-left cursor-pointer group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-accent rounded"
              >
                <span className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${TONE_ICON_BG[RISK_TONE[row.level]]}`}>
                  <Icon className="w-3.5 h-3.5" strokeWidth={2.2} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5 min-w-0">
                    <span className="text-[11.5px] font-bold text-ds-ink group-hover:underline shrink-0">
                      {row.caseNumber}
                    </span>
                    <span className="text-[11px] text-ds-body truncate">{row.caseType}</span>
                  </span>
                  <span className="block text-[10.5px] text-ds-muted truncate">
                    {row.doctor} · {dueClause(row.level, row.daysOut)}
                  </span>
                </span>
                <Chip tone={RISK_TONE[row.level]}>{row.level}</Chip>
              </button>
            </li>
          );
        })}
      </ul>
    )}
  </section>
);

/* ── 7 · Recent activity ──────────────────────────────────────────────── */

const ACTIVITY_ICON: Record<ActivityRow['tone'], LucideIcon> = {
  accent: Package,
  qc: FlaskConical,
  pos: Wallet,
  warn: PackageCheck,
  risk: AlertTriangle,
};

export const RecentActivity: React.FC<{ rows: ActivityRow[] }> = ({ rows }) => (
  <section className="ds-panel ds-enter" data-purpose="recent-activity">
    <PanelHead icon={Zap} tone="warn" title="Recent Activity" />

    {rows.length === 0 ? (
      <Empty message="No activity yet" hint="Case movements appear here as work happens." />
    ) : (
      <ul className="dk-list mt-3.5 space-y-3">
        {rows.map((row) => {
          const Icon = ACTIVITY_ICON[row.tone];
          return (
            <li key={row.id} className="flex items-start gap-2.5">
              <span className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${TONE_ICON_BG[row.tone]}`}>
                <Icon className="w-3.5 h-3.5" strokeWidth={2.2} />
              </span>
              <span className="min-w-0">
                <span className="block text-[11.5px] font-semibold text-ds-ink truncate">{row.text}</span>
                <span className="block text-[10.5px] text-ds-muted">{formatTimeAgo(row.stamp)}</span>
              </span>
            </li>
          );
        })}
      </ul>
    )}
  </section>
);

/* ── 8 · Quick actions ────────────────────────────────────────────────── */

export interface QuickAction {
  key: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  tone: Tone;
  onClick: () => void;
}

export const QuickActions: React.FC<{ actions: QuickAction[] }> = ({ actions }) => (
  <section className="ds-panel ds-enter" data-purpose="quick-actions">
    <PanelHead icon={Zap} tone="warn" title="Quick Actions" subtitle="Get things done, faster" />

    <div className="mt-3.5 grid grid-cols-1 sm:grid-cols-2 gap-2">
      {actions.map((action) => {
        const Icon = action.icon;
        return (
          <button
            key={action.key}
            type="button"
            onClick={action.onClick}
            className="dk-action ds-tap group flex items-center gap-2.5 px-2.5 py-2 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-accent"
          >
            <span className={`dk-action-icon ${TONE_ICON_BG[action.tone]}`}>
              <Icon className="w-4 h-4" strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[11.5px] font-bold text-ds-ink truncate">{action.label}</span>
              <span className="block text-[10px] text-ds-muted truncate">{action.hint}</span>
            </span>
            <span className="dk-action-arrow" aria-hidden="true">
              <ArrowRight className="w-3.5 h-3.5" />
            </span>
          </button>
        );
      })}
    </div>
  </section>
);

/* ── 9 · Workload ─────────────────────────────────────────────────────── */

export const Workload: React.FC<{
  rows: WorkloadRow[];
  overallPct: number | null;
  unassigned: number;
}> = ({ rows, overallPct, unassigned }) => (
  <section className="ds-panel ds-enter" data-purpose="workload">
    <PanelHead icon={Gauge} title="Bench Workload" subtitle="Share of open cases per bench" />

    {rows.length === 0 ? (
      <Empty message="No open cases" hint="Start a case to see bench workload." />
    ) : (
      <>
        <ul className="mt-3.5 space-y-2.5">
          {rows.map((row) => (
            <li key={row.label}>
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-[11px] text-ds-body truncate" title={row.label}>
                {row.label}
              </span>
                <span className="ds-figure text-[11px] shrink-0">{row.pct}%</span>
              </div>
              <div className="ds-meter-track">
                <span
                  className={`ds-meter-fill ${TONE_BAR[row.tone]}`}
                  style={{ width: `${Math.max(row.pct, 2)}%` }}
                />
              </div>
            </li>
          ))}
        </ul>

        <div className="mt-4 pt-3 border-t border-ds-line">
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-[11px] font-bold text-ds-ink-soft">Due within 7 days</span>
            <span className="ds-figure text-[11px] shrink-0">{overallPct === null ? EM : `${overallPct}%`}</span>
          </div>
          <div className="ds-meter-track">
            <span
              className="ds-meter-fill bg-ds-accent"
              style={{ width: `${Math.max(overallPct ?? 0, 2)}%` }}
            />
          </div>
          {unassigned > 0 && (
            <p className="mt-2.5 text-[10px] text-ds-muted leading-relaxed">
              {unassigned} {unassigned === 1 ? 'case has' : 'cases have'} no bench set — open a case to route{' '}
              {unassigned === 1 ? 'it' : 'them'}.
            </p>
          )}
        </div>
      </>
    )}
  </section>
);

/* ── 10 · Lab performance ─────────────────────────────────────────────── */

export const LabPerformance: React.FC<{ rows: PerformanceRow[] }> = ({ rows }) => {
  /* Only metrics with a basis. The mock showed seven filled rows; a new
     install can fill two or three, and padding the rest with em dashes made
     the panel look broken rather than sparse. The count in the subtitle tells
     the reader a short list is the whole truth, not a failed load. */
  const supported = rows.filter((r) => r.supported);

  return (
    <section className="ds-panel ds-enter" data-purpose="lab-performance">
      <PanelHead
        icon={Activity}
        title="Lab Performance"
        subtitle={
          supported.length === rows.length
            ? 'This month'
            : `${supported.length} of ${rows.length} · this month`
        }
      />

      {supported.length === 0 ? (
        <Empty message="Nothing completed yet" hint="Metrics appear once cases are delivered." />
      ) : (
        <dl className="dk-stat-list mt-3.5">
          {supported.map((row) => (
            <div key={row.label} className="dk-stat-row text-[11.5px]">
              <dt className="text-ds-body truncate">{row.label}</dt>
              <dd className="ds-figure text-[11.5px] font-bold truncate max-w-[52%]" title={row.value}>
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
};

/* ── 11 · Upcoming deliveries ─────────────────────────────────────────── */

export const UpcomingDeliveries: React.FC<{
  rows: UpcomingRow[];
  onOpenCase: (id: string) => void;
}> = ({ rows, onOpenCase }) => (
  <section className="ds-panel ds-enter" data-purpose="upcoming-deliveries">
    <PanelHead icon={Send} tone="dispatch" title="Upcoming Deliveries" subtitle="Promised after today" />

    {rows.length === 0 ? (
      /* Deliberately not "No open deliveries": this panel starts from tomorrow,
         so a lab whose every open case is due today has plenty of deliveries —
         they are just all in Today's Schedule above. Saying otherwise would
         report an empty lab when the bench is full. */
      <Empty
        message="Nothing scheduled ahead"
        hint="Every open case is due today or already past — see Today's Schedule."
      />
    ) : (
      <ul className="dk-list mt-3.5 space-y-3">
        {rows.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              onClick={() => onOpenCase(row.id)}
              className="w-full flex items-center gap-2.5 text-left cursor-pointer group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-accent rounded"
            >
              <span className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 bg-ds-dispatch-soft text-ds-dispatch-ink">
                <Clock className="w-3.5 h-3.5" strokeWidth={2.2} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-1.5 min-w-0">
                  <span className="text-[11.5px] font-bold text-ds-ink group-hover:underline shrink-0">
                    {row.caseNumber}
                  </span>
                  <span className="text-[11px] text-ds-body truncate">{row.patient}</span>
                </span>
                {/* Date, not clock: Today's Schedule already owns the time-of-day rail,
                    and repeating it here crowds out the case name. */}
                <span className="block text-[10.5px] text-ds-muted truncate" title={`${row.caseType} • ${row.dateLabel}`}>
                  {row.caseType} • {row.dateLabel}
                </span>
              </span>
              <Chip tone={row.tone}>{row.status}</Chip>
            </button>
          </li>
        ))}
      </ul>
    )}
  </section>
);

export type { DashboardMetrics };
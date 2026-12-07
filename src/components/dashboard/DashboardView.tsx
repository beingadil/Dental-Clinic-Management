/**
 * Dashboard.
 *
 * This file is now deliberately thin: it reads app state, hands it to
 * `computeDashboardMetrics`, and lays the panels out on the reference grid.
 * All arithmetic lives in dashboardMetrics.ts, all markup lives in
 * dashboard-panels.tsx.
 *
 * Layout intent, top to bottom:
 *   greeting   → who you are and the one action you take most
 *   KPI row    → four numbers, each a different question
 *   workflow   → where work sits, plus what is late and what is going out today
 *   money      → collections, and what could still go wrong
 *   activity   → what just happened, and what to do next
 *   closing bar→ the promise the lab makes to its clinics
 */
import React, { useMemo } from 'react';
import { useApp } from '../../context/AppContext';
import { computeDashboardMetrics } from './dashboardMetrics';
import {
  CasesAtRisk,
  GreetingHeader,
  KpiCards,
  LabPerformance,
  NeedsAttention,
  ProductionWorkflow,
  QuickActions,
  RecentActivity,
  RevenueCollections,
  TodaySchedule,
  UpcomingDeliveries,
  Workload,
  type QuickAction,
} from './dashboard-panels';
import { STAGE_QUEUE } from './dashboard-panels';
import { Masonry, type MasonryItem } from './useMasonry';
import { useDashboardLayout, visiblePanels } from './useDashboardLayout';
import { PANEL_KEYS, PANEL_LABELS, rankOf } from './panelRegistry';
import { PanelShell } from './PanelControls';
import { PanelLayoutBar } from './PanelLayoutBar';
import { UpdatePill } from './UpdatePill';
import { CaseDetailModal } from '../cases/CaseDetailModal';
import { CaseJobSlipModal } from '../cases/CaseJobSlipModal';
import { ShadeGuideModal } from './ShadeGuideModal';
import { DeliveryCalendarModal } from './DeliveryCalendarModal';
import { CaseQueueModal, type QueueId } from './CaseQueueModal';
import { getTodayStr } from '../../utils/dateUtils';
import {
  ClipboardList,
  CreditCard,
  FlaskConical,
  Hospital,
  Package,
  Receipt,
  Send,
  ShoppingCart,
} from 'lucide-react';
import type { DentalCase } from '../../types';

interface DashboardViewProps {
  onOpenNewCaseModal: () => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({ onOpenNewCaseModal }) => {
  const { cases, invoices, allPayments, labs, user, userPreferences, setCurrentView, updateCase } = useApp();

  /* Dashboard rows open the same Job Slip the Case Workstation opens, so a
   case behaves identically wherever it is clicked. The full CaseDetailModal
   is reserved for editing. */
  const [slipCase, setSlipCase] = React.useState<DentalCase | null>(null);
const [showShadeGuide, setShowShadeGuide] = React.useState(false);
const [showCalendar, setShowCalendar] = React.useState(false);
const [queue, setQueue] = React.useState<QueueId | null>(null);
const [pendingShade, setPendingShade] = React.useState<string | null>(null);
  /** The shell's new-case modal takes no shade, so the shade-guide path opens
   *  its own wizard instance carrying the pick through. */
  const [shadeWizardOpen, setShadeWizardOpen] = React.useState(false);

  const todayStr = getTodayStr();

  /* The Revenue panel's window, defaulting to the current calendar month.
     Owned here because the panel is presentational and the metrics are
     computed once for the whole board. */
  const [revenueRange, setRevenueRange] = React.useState(() => {
    const first = `${todayStr.slice(0, 7)}-01`;
    const [y, m] = todayStr.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    return { from: first, to: `${todayStr.slice(0, 7)}-${String(lastDay).padStart(2, '0')}` };
  });

  const metrics = useMemo(
    () =>
      computeDashboardMetrics({
        cases, invoices, payments: allPayments, labs, todayStr, revenueRange,
      }),
    [cases, invoices, allPayments, labs, todayStr, revenueRange]
  );

  const openCase = (id: string) => {
    const match = cases.find((c) => c.id === id);
    if (match) setSlipCase(match);
  };

  /** First case sitting in the given status — used by the quick actions that
   *  advance a case rather than navigate. Advancing the *oldest* such case is
   *  deliberate: picking arbitrarily would change whichever row happened to
   *  render first, which is not a decision the user made. */
  /* These two tiles used to call `advanceOldest`, which picked whichever case
   * happened to be earliest in a stage and wrote a status change the user
   * never saw, to a case they were not looking at. A tile that mutates an
   * invisible record is worse than no tile: the click appears to do nothing
   * and the workflow changes underneath. They now open the relevant queue and
   * let the technician move the case they actually mean, in the open. */
  const nextStageTile = (
    queue: QueueId,
    label: string,
    hint: string,
    icon: typeof Package,
    tone: QuickAction['tone'],
  ): QuickAction => ({
    key: queue,
    label,
    hint,
    icon,
    tone,
    onClick: () => setQueue(queue),
  });

  /* Every tile below now opens something genuinely distinct.
 *
 * Three of the original eight were category errors rather than duplicates:
 * there is no Patient entity at all (a patient is a field on a case), there
 * is no purchase-order entity (the "Catalog" view is the materials and
 * services price list), and invoices are created automatically the moment a
 * case is registered, so there is no invoice composer to open. Rather than
 * leave two tiles pointing at the same view and one pointing at a screen that
 * cannot exist, those became the actions this build can actually perform. */
  const quickActions: QuickAction[] = [
    {
      key: 'new_case',
      label: 'New Case',
      hint: 'Case + invoice',
      icon: ClipboardList,
      tone: 'accent',
      onClick: onOpenNewCaseModal,
    },
    {
      key: 'payment',
      label: 'Record Payment',
      hint: 'Allocate to invoices',
      icon: CreditCard,
      tone: 'pos',
      /* Payments are recorded in Billing & Invoices only. This tile navigates
         there instead of opening its own copy of the recorder — see the note
         where the modal used to be mounted. */
      onClick: () => setCurrentView('billing'),
    },
    {
      key: 'invoices',
      label: 'Receivables',
      hint: 'Invoices & balances',
      icon: Receipt,
      tone: 'warn',
      onClick: () => setCurrentView('billing'),
    },
    {
      key: 'shade',
      label: 'Shade Guide',
      hint: 'Pre-fill a shade',
      icon: FlaskConical,
      tone: 'qc',
      onClick: () => setShowShadeGuide(true),
    },
    {
      key: 'clinic',
      label: 'Add Clinic',
      hint: 'New dental clinic',
      icon: Hospital,
      tone: 'accent',
      onClick: () => setCurrentView('labs'),
    },
    {
      key: 'catalog',
      label: 'Materials',
      hint: 'Pricing catalog',
      icon: ShoppingCart,
      tone: 'warn',
      onClick: () => setCurrentView('catalog'),
    },
    nextStageTile('due_today', 'Due Today', 'Promised for today', Package, 'pos'),
    nextStageTile('ready', 'Ready to Dispatch', 'Cleared and waiting', Send, 'dispatch'),
  ];

  const scheduleDate = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  /* Registry, labels and key list come from panelRegistry so the Settings layout
     card filters saved layouts against exactly these keys. */

  const layout = useDashboardLayout(user?.id, PANEL_KEYS);
  const { keys: visibleKeys, spans } = visiblePanels(PANEL_KEYS, layout.prefs, layout.order);
  // Density and the drag lock are UserPreferences fields: Settings writes them
  // through the context, so the dashboard must read them from the same place.
  // Reading them off `user` (UserProfile) — where they never live — pinned the
  // dashboard to the default density and kept dragging locked for good.
  const density = userPreferences?.dashboard_density ?? 'default';
  const activeLayoutId = userPreferences?.dashboard_layout_id;
  const dragLocked = !activeLayoutId || activeLayoutId === 'default';

  /** Drag state for manual panel reordering (locked unless a custom layout is active). */
  const [dragKey, setDragKey] = React.useState<string | null>(null);
  const [overKey, setOverKey] = React.useState<string | null>(null);
  const handleDrop = (targetKey: string | null) => {
    if (!dragKey || dragLocked) return;
    layout.movePanel(dragKey, targetKey);
    setDragKey(null);
    setOverKey(null);
  };

  const panelContent: Record<string, React.ReactNode> = {
    workflow: (
      <ProductionWorkflow
        stages={metrics.workflow}
        onViewAll={() => setCurrentView('cases')}
        onOpenStage={(stage) => {
          const q = STAGE_QUEUE[stage.key];
          if (q) setQueue(q);
        }}
      />
    ),
    attention: (
      <NeedsAttention rows={metrics.attention} onReview={(key) => setQueue(key as QueueId)} />
    ),
    schedule: (
      <TodaySchedule
        rows={metrics.schedule}
        dateLabel={scheduleDate}
        onOpenCase={openCase}
        onViewCalendar={() => setShowCalendar(true)}
      />
    ),
    revenue: (
      <RevenueCollections
        revenue={metrics.revenue}
        range={revenueRange}
        onRangeChange={(from, to) => setRevenueRange({ from, to })}
        onInvoices={() => setCurrentView('billing')}
      />
    ),
    atRisk: (
      <CasesAtRisk
        rows={metrics.atRisk}
        onOpenCase={openCase}
        onViewAll={() => setQueue('open')}
      />
    ),
    activity: <RecentActivity rows={metrics.activity} />,
    quickActions: <QuickActions actions={quickActions} />,
    workload: (
      <Workload
        rows={metrics.workload.rows}
        overallPct={metrics.workload.overallPct}
        unassigned={metrics.workload.unassigned}
      />
    ),
    performance: <LabPerformance rows={metrics.performance} />,
    upcoming: <UpcomingDeliveries rows={metrics.upcoming} onOpenCase={openCase} />,
  };

  const renderPanel = (k: string): React.ReactNode => (
      <PanelShell
        label={PANEL_LABELS[k]}
        rank={rankOf(k)}
        pinned={layout.prefs.pinned.includes(k)}
        wide={layout.prefs.wide.includes(k)}
        onPin={() => layout.togglePin(k)}
        onWide={() => layout.toggleWide(k)}
        onHide={() => layout.toggleHidden(k)}
      >
        {/* Drag handle + drop target live on the panel wrapper, so a locked
            layout simply never mounts them and the cards cannot be moved. */}
        <div
          className="ds-panel-pad h-full"
          draggable={!dragLocked}
          onDragStart={(e) => {
            if (dragLocked) return;
            setDragKey(k);
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', k);
          }}
          onDragEnd={() => {
            setDragKey(null);
            setOverKey(null);
          }}
          onDragOver={(e) => {
            if (dragLocked || !dragKey || dragKey === k) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (overKey !== k) setOverKey(k);
          }}
          onDragLeave={() => {
            if (overKey === k) setOverKey(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            handleDrop(k);
          }}
          data-dragging={dragKey === k || undefined}
          data-drop-target={overKey === k || undefined}
          /* The packer emits panels column-major, so DOM order is NOT the
             reading order. This tag makes a panel identifiable by position on
             screen, which is the only way to see that a drag actually moved
             something (and that it survived a reload). */
          data-panel-key={k}
        >
          {panelContent[k]}
        </div>
      </PanelShell>
  );

  /* Lead rank renders OUTSIDE the packer, above it. Two structural reasons: a
     full-width panel is not expressible as a masonry span (the largest span is
     the column count), and an axis the packer is free to reorder is not an
     axis. It keeps its own controls, so `Hide panel` still works and a hidden
     lead panel simply does not render. */
  const leadKeys = visibleKeys.filter((k) => rankOf(k) === 'lead');
  const gridKeys = visibleKeys.filter((k) => rankOf(k) !== 'lead');

  const masonryItems: MasonryItem[] = gridKeys.map((k) => ({
    key: k,
    span: spans[k] ?? 1,
    children: renderPanel(k),
  }));

  return (
    <div className={`ds-ambient ds-deck space-y-4 pb-10 ds-density-${density}`} data-purpose="dashboard">
      <GreetingHeader
        userName={user?.name || 'there'}
        onNewCase={onOpenNewCaseModal}
        activeCases={metrics.kpis.activeCases}
        inProduction={metrics.kpis.inProduction}
        clinicCount={metrics.clinicCount}
        totalCases={cases.length}
      />

      {/* Update notice: install a new version and restart from here without
          leaving the dashboard. Silent until there is something to do. */}
      <UpdatePill />

      <KpiCards
        kpis={metrics.kpis}
        onGo={setCurrentView}
        totalCases={cases.length}
        upcomingCount={metrics.upcoming.length}
        billed={metrics.kpis.totalBilled}
      />

      {/* Panels are measured and packed into equal-height columns (see
          useMasonry.ts) rather than left to CSS columns, which only
          approximately balanced them. Order is tallest-first inside the packer,
          so the tall panels pair across the top instead of stacking at the end.

          Which panels appear, in what order, and how wide is the reader's
          choice, persisted per user — so the canonical order below is the
          default, not a cage. */}
      <PanelLayoutBar
        hiddenCount={layout.prefs.hidden.length}
        hidden={layout.prefs.hidden}
        labels={PANEL_LABELS}
        dragLocked={dragLocked}
        onRestore={(k) => {
          if (layout.prefs.hidden.includes(k)) layout.toggleHidden(k);
        }}
        onReset={layout.reset}
      />

      {leadKeys.map((k) => (
        <div key={k}>{renderPanel(k)}</div>
      ))}

      <Masonry items={masonryItems} measureKey={`${density}-${metrics.atRisk.length}-${metrics.schedule.length}-${metrics.upcoming.length}-${metrics.workload.rows.length}`} />

      {slipCase && (
        <CaseJobSlipModal caseData={slipCase} onClose={() => setSlipCase(null)} />
      )}

      <DeliveryCalendarModal
        isOpen={showCalendar}
        cases={cases}
        todayStr={todayStr}
        onSelectCase={(c) => setSlipCase(c)}
        onOpenNewCase={() => {
          setShowCalendar(false);
          onOpenNewCaseModal();
        }}
        onUpdateCaseStatus={updateCase}
        onClose={() => setShowCalendar(false)}
      />

      <CaseQueueModal
        queue={queue}
        cases={cases}
        onSelectCase={setSlipCase}
        onOpenWorkstation={() => {
          setQueue(null);
          setCurrentView('cases');
        }}
        onClose={() => setQueue(null)}
      />

      {/* Shade Guide needs a real modal. Payment no longer does: it is a
          navigation hop to Billing & Invoices, which is the only place a
          payment is recorded. */}

      {showShadeGuide && (
        <ShadeGuideModal
          onClose={() => setShowShadeGuide(false)}
          onSelectShade={(shade) => {
            // Carry the picked shade straight into a new case, which is what
            // the shade guide is for — otherwise the pick goes nowhere.
            setShowShadeGuide(false);
            setPendingShade(shade);
            setShadeWizardOpen(true);
          }}
        />
      )}

      {shadeWizardOpen && (
        <CaseDetailModal
          initialShade={pendingShade ?? undefined}
          onClose={() => {
            setShadeWizardOpen(false);
            setPendingShade(null);
          }}
        />
      )}
    </div>
  );
};
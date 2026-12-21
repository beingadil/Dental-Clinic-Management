import React, { Suspense, lazy, useState } from 'react';
import { AppProvider, useApp } from './context/AppContext';
import { Header } from './components/common/Header';
import { AutoUpdatePanel } from './components/common/AutoUpdatePanel';
import { SyncStatusBanner } from './components/common/SyncStatusBanner';
import { SaveFailureBanner } from './components/common/SaveFailureBanner';
import { Sidebar } from './components/common/Sidebar';
import { LockScreen } from './components/common/LockScreen';
import { LoginPage } from './components/auth/LoginPage';
import { AtRestMigrationDialog } from './components/auth/AtRestMigrationDialog';
import { GlobalToast } from './components/common/GlobalToast';
import { VoiceShell } from './components/voice/VoiceShell';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { UnknownView, ViewLoadingFallback } from './components/common/ViewFallbacks';
import { reportsTabForView } from './components/common/financeTabs';
import { ModuleAccessGate } from './components/common/ModuleAccessGate';
import { lockAllModules, lockModule, moduleForView } from './services/moduleSecurity';
import { JarvisProvider } from './context/JarvisProvider';

// View modules are code-split: each mounts only when its tab is opened. The
// app shell (auth, sidebar, header, toasts) stays in the eager chunk so first
// paint doesn't download every screen. The Suspense fallback is a lightweight
// skeleton (ViewFallbacks) rather than null: on a slow disk or during an update
// a chunk can take visibly long, and a blank page reads as a failed click.
const DashboardView = lazy(() =>
  import('./components/dashboard/DashboardView').then((m) => ({ default: m.DashboardView }))
);
const CaseListView = lazy(() =>
  import('./components/cases/CaseListView').then((m) => ({ default: m.CaseListView }))
);
const CaseDetailModal = lazy(() =>
  import('./components/cases/CaseDetailModal').then((m) => ({ default: m.CaseDetailModal }))
);
const LabListView = lazy(() =>
  import('./components/labs/LabListView').then((m) => ({ default: m.LabListView }))
);
const BillingView = lazy(() =>
  import('./components/billing/BillingView').then((m) => ({ default: m.BillingView }))
);
const ReportsView = lazy(() =>
  import('./components/reports/ReportsView').then((m) => ({ default: m.ReportsView }))
);
const NotificationsView = lazy(() =>
  import('./components/notifications/NotificationsView').then((m) => ({ default: m.NotificationsView }))
);
const SettingsView = lazy(() =>
  import('./components/settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const CatalogView = lazy(() =>
  import('./components/catalog/CatalogView').then((m) => ({ default: m.CatalogView }))
);
const PrintInvoicesView = lazy(() =>
  import('./components/billing/PrintInvoicesView').then((m) => ({ default: m.PrintInvoicesView }))
);
const ExpensesView = lazy(() =>
  import('./components/expenses/ExpensesView').then((m) => ({ default: m.ExpensesView }))
);

const MainAppContent: React.FC = () => {
  // The whole context object is kept (not just the fields the shell needs)
  // because the dev fixture handle below has to call the SAME setters the UI
  // calls. A ref is used rather than a dependency so the handle survives every
  // re-render and always sees the current state — `addCase` numbers cases from
  // the render closure it was created in, so a stale handle books duplicates.
  const app = useApp();
  const {
    user,
    signingIn,
    currentView,
    selectedCaseForModal,
    setSelectedCaseForModal,
    atRestMigration,
    acknowledgeAtRestMigration,
    setCurrentView,
  } = app;
  // Analytics & Reports is a nav GROUP of two views; the rail (and the role
  // login redirect) hands over a view id, this resolves which surface it is.
  const reportsTab = reportsTabForView(currentView);
  const [isNewCaseModalOpen, setIsNewCaseModalOpen] = useState(false);
  const appRef = React.useRef(app);
  appRef.current = app;

  /**
   * Module locks are opened per visit, not per session. The gate components
   * remember an unlock in the service's session set; this shell effect closes
   * the module the operator just left, so coming back asks again. Switching
   * between views of the SAME module (Payment Receive ↔ Print Invoices,
   * Ledger ↔ Statements) does not touch the unlock.
   */
  const currentModule = moduleForView(currentView);
  const previousModuleRef = React.useRef(currentModule);
  React.useEffect(() => {
    const previous = previousModuleRef.current;
    if (previous && previous !== currentModule) lockModule(previous);
    previousModuleRef.current = currentModule;
  }, [currentModule]);

  /** A different operator never inherits the previous operator's unlocks. */
  const userId = user?.id ?? null;
  React.useEffect(() => {
    lockAllModules();
  }, [userId]);

  React.useEffect(() => {
    // Dev-only demo fixtures. The guard is written POSITIVELY on purpose:
    // `import.meta.env.DEV` is substituted with `false` at build time, so the
    // whole `if` block — and therefore the only reference to
    // src/dev/demoFixtures — is removed before Rollup decides what to emit. The
    // negative form (`if (!DEV) return;` followed by the import) relies on
    // Rollup inferring unreachable code after an unconditional return, which is
    // a much weaker guarantee for the one thing this file must never do: ship.
    //
    // Do NOT hoist this into a module-level `lazy(() => import(...))` either —
    // that call is real, Rollup keeps it, and the fixture ships.
    // tests/dev/demoFixturesDevOnly.test.ts guards this arrangement.
    if (import.meta.env.DEV) {
      let uninstall: (() => void) | undefined;
      void import('./dev/demoFixtures').then((m) => {
        uninstall = m.installDemoFixtures(() => appRef.current);
      });
      return () => uninstall?.();
    }
  }, []);

  /**
   * One branch per view id, with a real default.
   *
   * This used to be a pile of independent `currentView === '...'` conditions
   * and no else: an id the shell did not know (a Jarvis `navigate` target, a
   * stale saved view, a renamed id) rendered a blank content area with no
   * error - which a non-technical operator reads as a hang. A `switch` makes
   * the fallback structural instead of something each new view has to
   * remember to preserve.
   *
   * Reports is a GROUP of view ids resolved from its own declaration, so it is
   * checked first rather than being a literal case here.
   */
  const renderCurrentView = () => {
    if (reportsTab) {
      /* The gate receives the active tab id, so a Reports password can cover
         the whole group or only the views chosen in Settings. Once one covered
         tab is unlocked the module-wide session unlock covers the rest of the
         group; navigating out is what makes the shell close it again. */
      return (
        <ModuleAccessGate key={currentView} module="reports" view={reportsTab}>
          <ReportsView activeTab={reportsTab} />
        </ModuleAccessGate>
      );
    }

    switch (currentView) {
      case 'dashboard':
        return (
          <ModuleAccessGate module="dashboard" view={currentView}>
            <DashboardView onOpenNewCaseModal={() => setIsNewCaseModalOpen(true)} />
          </ModuleAccessGate>
        );
      case 'cases':
        /* The same shell-level create dialog the dashboard asks for: a view's
           own dialog would be positioned by `<main>`, not by the window. */
        return (
          <ModuleAccessGate module="cases" view={currentView}>
            <CaseListView onOpenNewCaseModal={() => setIsNewCaseModalOpen(true)} />
          </ModuleAccessGate>
        );
      case 'labs':
        return (
          <ModuleAccessGate module="labs" view={currentView}>
            <LabListView />
          </ModuleAccessGate>
        );
      case 'billing':
        return (
          <ModuleAccessGate module="billing" view={currentView}>
            <BillingView />
          </ModuleAccessGate>
        );
      case 'print-invoices':
        return (
          <ModuleAccessGate module="billing" view={currentView}>
            <PrintInvoicesView />
          </ModuleAccessGate>
        );
      case 'catalog':
        return (
          <ModuleAccessGate module="catalog" view={currentView}>
            <CatalogView />
          </ModuleAccessGate>
        );
      case 'expenses':
        return (
          <ModuleAccessGate module="billing" view={currentView}>
            <ExpensesView />
          </ModuleAccessGate>
        );
      case 'notifications':
        return (
          <ModuleAccessGate module="notifications" view={currentView}>
            <NotificationsView />
          </ModuleAccessGate>
        );
      case 'settings':
        return <SettingsView />;
      default:
        return <UnknownView view={currentView} onGoHome={() => setCurrentView('dashboard')} />;
    }
  };

  /* The locked screen's credentials are still being signed in: keep the boot
     splash up instead of flashing the login page between unlock and routing. */
  if (signingIn) {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center bg-slate-50 gap-4">
        <div className="w-10 h-10 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
        <div className="text-slate-600 font-medium">Unlocking…</div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <LoginPage />
        <GlobalToast />
      </>
    );
  }

  return (
    <div className="app-atmos h-screen bg-ds-sunken flex font-sans text-ds-ink antialiased selection:bg-ds-accent selection:text-white overflow-hidden">
      {/* One room for every module. The orbs are decorative only: they sit
          behind the shell's glass rail and header, and no reading is ever painted
          directly on them. Insight used to carry its own copy of this
          atmosphere; promoting it here is what makes the whole product one
          place instead of a set of rooms with different wallpaper. */}
      <div aria-hidden className="app-room">
        <span className="app-room-orb app-room-orb--a" />
        <span className="app-room-orb app-room-orb--b" />
        <span className="app-room-orb app-room-orb--c" />
      </div>
      <LockScreen />
      {/* The one-time encryption migration's notice: shown over the shell
          until the administrator acknowledges who needs a password reset. */}
      {atRestMigration && (
        <AtRestMigrationDialog
          accounts={atRestMigration.accounts}
          onDone={acknowledgeAtRestMigration}
        />
      )}
      {/* Keyboard users land here first. Without it, reaching the dashboard
          means tabbing through the whole rail and then every header control on
          every page load — the rail comes first in DOM order because it is
          rendered first, so this link is the only way past it. `href` targets
          the <main> below, which is the first element that is actually content. */}
      <a href="#main-content" className="ds-skip-link">
        Skip to dashboard
      </a>

      {/* Responsive Left Sidebar */}
      <Sidebar />

      {/* Main Column: Top Header + View Content

          `relative` is load-bearing: it is the containing block for the
          full-page case viewer, which is `absolute inset-0`. Without a
          positioned ancestor that layer resolved against the viewport and
          covered the nav rail — which reads to the user as "the sidebar
          minimised when I opened a case job". Because this column is a plain
          flex sibling of <Sidebar />, confining the viewer here keeps the rail
          fully interactive and tracks its width whether expanded or collapsed,
          with no breakpoint arithmetic. */}
      <div className="relative flex-1 flex flex-col min-w-0 h-screen overflow-hidden">
        {/* Shown whenever the last SQLite collection sync failed — never silent */}
        <SyncStatusBanner />

        {/* Shown whenever the database could not be WRITTEN to storage — the
            difference between "your changes are in memory only" and losing
            them at close. Cleared by the next successful save. */}
        <SaveFailureBanner />

        {/* Connectivity + last-save status moved into the rail's version
            strip (Sidebar.tsx) — the sidebar is persistent on every view, so
            the status is still visible without scrolling, and the header
            becomes a clean floating pane. */}

        {/* Top Header */}
        <Header />

        {/* View Main Content Area wrapped in Error Boundary */}
        {/* pb-24 below lg: the mobile bottom bar is a fixed ~60px strip and the
            last card's own bottom padding is not enough to clear it, so the
            final row of every view sat underneath the navigation and could not
            be read or tapped. Axis utilities only (px/pt/pb, never p-*) so no
            shorthand can fight the bottom value at a breakpoint. */}
        {/* The dot grid is the CANVAS, so it is painted on the shell above
            (`.app-atmos`) — not here. On `main` it was a rectangle that started
            exactly at the header's bottom edge and 12px inside the header's
            rounded corner, so the texture read as a tinted square separating
            the header from the board.

            `contain-content` is gone for a harder reason: `contain: content`
            includes LAYOUT containment, which makes `main` the containing block
            for `position: fixed` descendants. Every view's dialog is rendered
            inside this element, so "Create New Case" opened a centred card
            inside the content column instead of a full-screen editor (the
            dashboard's version lived in App.tsx, outside main, and was fine). */}
        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 px-3 pt-3 pb-24 sm:px-4 sm:pt-4 lg:px-5 lg:pt-5 lg:pb-5 overflow-x-clip overflow-y-auto focus-visible:outline-none"
        >
          <div className="w-full max-w-[1880px] 2xl:max-w-[2100px] mx-auto space-y-6">
            <ErrorBoundary>
              {/* A lazy chunk resolving is a real gap: the previous view is
                  already unmounted, so `null` paints an empty page that reads
                  as a failed navigation. The skeleton is cheap and announced. */}
              <Suspense fallback={<ViewLoadingFallback />}>{renderCurrentView()}</Suspense>
            </ErrorBoundary>
          </div>
        </main>
      </div>

      {/* Quick Create Case Modal triggered from Top Header / Dashboard button.
          Behind the SAME module gate as the Cases view: a modal mounted in the
          shell must not hand out case data past a password the view enforces. */}
      {isNewCaseModalOpen && (
        <ErrorBoundary>
          <ModuleAccessGate module="cases" view="cases">
            <CaseDetailModal onClose={() => setIsNewCaseModalOpen(false)} />
          </ModuleAccessGate>
        </ErrorBoundary>
      )}

      {/* Case Detail Modal triggered from Global Search or Notifications - the
          path that used to bypass the Cases password entirely. */}
      {selectedCaseForModal && (
        <ErrorBoundary>
          <ModuleAccessGate module="cases" view="cases">
            <CaseDetailModal
              initialCase={selectedCaseForModal}
              onClose={() => setSelectedCaseForModal(null)}
            />
          </ModuleAccessGate>
        </ErrorBoundary>
      )}

      {/* Auto-installer: downloads and verifies updates on its own, then asks
          for a restart before the app is ever closed. The old "a newer
          installer is available" banner is gone — it could never update. */}
      <AutoUpdatePanel />

      {/* Global In-App Toast & Confirmation Modal */}
      <GlobalToast />
      <VoiceShell />
    </div>
  );
};

export function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <JarvisProvider>
          <MainAppContent />
        </JarvisProvider>
      </AppProvider>
    </ErrorBoundary>
  );
}

export default App;

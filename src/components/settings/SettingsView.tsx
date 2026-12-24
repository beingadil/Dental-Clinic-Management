import React, { useState, useMemo, useEffect, useCallback, Suspense, lazy } from 'react';
import { useAppAuth } from '../../context/AppContext';
import { useTransientMessage, TransientBanner } from '../common/useTransient';
import { initBackupScheduler } from '../../services/backupScheduler';
import { getDatabase } from '../../db';
import {
  Settings,
  ShieldCheck,
  Database,
  HardDrive,
  Palette,
  Trash2,
  Sliders,
  User,
  Printer,
  ArrowUpCircle,
  Activity,
  Bot,
} from 'lucide-react';
import { TabsNav } from '../common/ui';
import { canManageSystem, type SystemAction } from '../../services/permissions';
/* One chunk per tab: opening Settings used to parse all eleven tab modules
   even though exactly one renders. Ids, labels and order in `tabDefs` are
   untouched; the lazy wrappers keep the same named exports and props. */
const BrandingTab = lazy(() =>
  import('./BrandingTab').then((m) => ({ default: m.BrandingTab }))
);
const AccountTab = lazy(() =>
  import('./AccountTab').then((m) => ({ default: m.AccountTab }))
);
const UsersTab = lazy(() =>
  import('./UsersTab').then((m) => ({ default: m.UsersTab }))
);
const BackupTab = lazy(() =>
  import('./BackupTab').then((m) => ({ default: m.BackupTab }))
);
const TestingTab = lazy(() =>
  import('./TestingTab').then((m) => ({ default: m.TestingTab }))
);
const PreferencesTab = lazy(() =>
  import('./PreferencesTab').then((m) => ({ default: m.PreferencesTab }))
);
const ModuleSecurityTab = lazy(() =>
  import('./ModuleSecurityTab').then((m) => ({ default: m.ModuleSecurityTab }))
);
const PrintTab = lazy(() =>
  import('./PrintTab').then((m) => ({ default: m.PrintTab }))
);
const JarvisAuditTab = lazy(() =>
  import('./JarvisAuditTab').then((m) => ({ default: m.JarvisAuditTab }))
);
const JarvisAiTab = lazy(() =>
  import('./JarvisAiTab').then((m) => ({ default: m.JarvisAiTab }))
);
const UpdatesTab = lazy(() =>
  import('./UpdatesTab').then((m) => ({ default: m.UpdatesTab }))
);


/** Settings container (P3 split): header, tabs, shared backupMessage +
    liveTableStats; each tab lives in its own file. */
export const SettingsView: React.FC = () => {
  const { user } = useAppAuth();
  // F2: tab visibility now FOLLOWS the permission matrix. canManageSystem is
  // the single owner of "may this role touch this area"; every guarded tab
  // re-checks at its action sites too (hiding is not enforcement). The old
  // local widening (isAdmin grants everything except users:manage) is gone —
  // it diverged from the tested matrix and out-lived its 4-role era.
  const may = (a: SystemAction) => canManageSystem(user, a);

  const [activeTab, setActiveTab] = useState<'branding' | 'account' | 'users' | 'backup' | 'testing' | 'preferences' | 'print' | 'security' | 'updates' | 'audit' | 'jarvis'>('branding');
  /* Shared by BackupTab and TestingTab, so it lives here rather than in either
     tab. `useTransientMessage` owns the timer: the old version set it with a
     bare `setTimeout(() => setBackupMessage(null), N)` inside two async
     handlers, which was never cleared — a tab unmounted inside the window left
     a live timer writing to a state that no longer had a component, and a
     second export inside the window stacked timers so the first banner cleared
     early. Children pass a per-call duration because backup uses 6s for
     "export in progress" and 5s for a failure. */
  const [backupMessage, flashBackupMessage, clearBackupMessage] = useTransientMessage(5000);
  const setBackupMessage = useCallback(
    (m: { type: 'success' | 'error'; text: string } | null, durationMs?: number) => {
      if (m === null) {
        clearBackupMessage();
        return;
      }
      flashBackupMessage(m.type, m.text, durationMs);
    },
    [flashBackupMessage, clearBackupMessage],
  );

  useEffect(() => {
    initBackupScheduler();
  }, []);

  // Live SQLite table statistics (real database, not legacy localStorage counts)
  const liveTableStats = useMemo(() => {
    try {
      const db = getDatabase();
      return db
        .all<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'schema_migrations' AND name NOT LIKE 'legacy_%' ORDER BY name`
        )
        .map((t) => ({
        name: t.name,
        rows: db.rowCount(t.name),
      }));
    } catch {
      return [];
    }
  }, []);

  // D9 — one registry drives both the wide-screen rail and the narrow-screen
  // segmented control, so a permission change can never hide a tab in one
  // layout while leaving it reachable in the other.
  const tabDefs = [
    { id: 'branding', label: 'Branding & Identity', icon: Palette, group: 'Identity & Print', allowed: may('branding:edit') },
    { id: 'print', label: 'Print & Documents', icon: Printer, group: 'Identity & Print', allowed: may('print:edit') },

    { id: 'account', label: 'My Account & Security', icon: User, group: 'Account & Access', allowed: true },
    { id: 'preferences', label: 'Application Defaults', icon: Sliders, group: 'Account & Access', allowed: true },
    { id: 'audit', label: 'Jarvis Audit', icon: Activity, group: 'Account & Access', allowed: true },
    /* Not `true` and not `prefs:edit`: this tab edits the machine-wide AI
       provider keys and endpoint. `prefs:edit` is held by every built-in role
       (Audit Checker included), so it never was a gate. `ai:configure` is
       Super Admin only (pinned in DESTRUCTIVE_ACTIONS). */
    { id: 'jarvis', label: 'Jarvis AI', icon: Bot, group: 'Account & Access', allowed: may('ai:configure') },
    { id: 'security', label: 'Module Security', icon: ShieldCheck, group: 'Account & Access', allowed: may('users:manage') },
    { id: 'backup', label: 'Database & Backup', icon: Database, group: 'Data & System', allowed: may('backup:restore') },
    { id: 'testing', label: 'System Reset', icon: Trash2, group: 'Data & System', allowed: may('data:wipe') },
    { id: 'updates', label: 'Updates', icon: ArrowUpCircle, group: 'Data & System', allowed: may('updates:install') },
  ] as const;
  const visibleTabs = tabDefs.filter((t) => t.allowed);
  const tabGroups = visibleTabs.reduce<Record<string, { id: string; label: string; icon: typeof Palette }[]>>((acc, t) => {
    (acc[t.group] = acc[t.group] || []).push(t);
    return acc;
  }, {});

  /* Opening on a tab this role cannot see left the page blank: the nav had no
     current item and the content area rendered nothing (08-021). Fall back to
     the first allowed tab, and again whenever a permission change hides the
     active one. Runs after the render that observed the mismatch, so it never
     loops: once activeTab is allowed the condition is false. */
  useEffect(() => {
    if (!visibleTabs.some((t) => t.id === activeTab)) {
      setActiveTab((visibleTabs[0]?.id ?? 'account') as typeof activeTab);
    }
  }, [activeTab, visibleTabs]);

  return (
    /* `.ms-surface` on the module root is the whole migration lever: every
       tab is assembled from Tailwind's raw slate scale, and the shared contract
       in module-surface.css re-points `bg-white`, `bg-slate-50`, the three
       hairlines and every field inside this subtree to the module tokens. Each
       tab's card root then carries `.ms-panel` for the plate. Nothing here
       changes behaviour: role gating, the typed-PURGE wipe gate and the
       amber/rose confirmations keep their own utilities and their own voice. */
    <div className="ds-settings ms-surface space-y-6">
      {/* Header Title Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ds-ink tracking-tight flex items-center gap-2.5">
            <Settings className="w-7 h-7 text-ds-accent" />
            System Control & Settings
          </h1>
          <p className="text-xs text-ds-muted mt-1">
            Manage laboratory branding, custom bank billing, SQLite backups, software testing reset, and system wipe tools.
          </p>
        </div>

        {/* Quick Storage Badge */}
        <div className="flex items-center gap-2 bg-ds-sunken border border-ds-line px-3.5 py-1.5 rounded-2xl text-xs font-semibold text-ds-ink-soft self-start md:self-auto">
          <HardDrive className="w-4 h-4 text-ds-accent" />
          <span>SQLite Database: <strong className="text-ds-ink font-mono tabular-nums">{liveTableStats.reduce((a, t) => a + t.rows, 0).toLocaleString()} rows</strong></span>
        </div>
      </div>

      {/* Identity card — a plane, not a pane. Who you are signed in as is a
          setting, not an overlay; it has no reason to blur what is behind it. */}
      <div className="ms-panel p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white font-bold text-lg flex items-center justify-center shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]">
            {user?.name ? user.name.charAt(0).toUpperCase() : 'D'}
          </div>
          <div>
            <h3 className="font-bold text-ds-ink text-sm">{user?.name || 'My Account'}</h3>
            <p className="text-xs text-ds-muted">{user?.email || 'Not set'}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 bg-ds-sunken text-ds-ink-soft px-3.5 py-1.5 rounded-full text-xs font-semibold border border-ds-line self-start md:self-auto">
          <ShieldCheck className={`w-4 h-4 ${may('users:manage') ? 'text-ds-accent' : 'text-ds-muted'}`} />
          <span>Role: <strong className="text-ds-ink">{user?.role || '—'}</strong></span>
        </div>
      </div>

      {/* D9 — grouped rail at 1280px and up, segmented control below that. */}
      <div className="xl:grid xl:grid-cols-[240px_minmax(0,1fr)] xl:gap-6 xl:items-start">
        <nav
          aria-label="Settings sections"
          className="ms-panel hidden xl:block xl:sticky xl:top-6 p-3"
        >
          {Object.entries(tabGroups).map(([group, tabs]) => (
            <div key={group} className="mb-3 last:mb-0">
              <p className="px-2.5 pb-1.5 text-[11px] font-bold uppercase tracking-widest text-ds-muted">
                {group}
              </p>
              <ul className="space-y-0.5">
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = activeTab === tab.id;
                  return (
                    <li key={tab.id}>
                      <button
                        type="button"
                        onClick={() => setActiveTab(tab.id as typeof activeTab)}
                        aria-current={active ? 'page' : undefined}
                        data-active={active ? 'true' : undefined}
                        className="set-nav-row w-full flex items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2 text-left text-xs font-semibold text-ds-muted cursor-pointer"
                      >
                        <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-brand-600' : 'text-ink-muted'}`} />
                        <span className="truncate">{tab.label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="min-w-0 space-y-6">
          <div className="xl:hidden">
            <TabsNav
              activeTab={activeTab}
              onChange={(t) => setActiveTab(t)}
              variant="pills"
              tabs={visibleTabs.map(({ id, label, icon }) => ({ id, label, icon }))}
            />
          </div>

      <TransientBanner message={backupMessage} />

      {/* One boundary for all tabs: only one renders at a time, and the chunks
          are local files that resolve in milliseconds, so a fallback would
          only flash. Same reasoning as the shell-level Suspense in App.tsx. */}
      <Suspense fallback={null}>
        {activeTab === 'branding' && may('branding:edit') && <BrandingTab />}
        {activeTab === 'account' && (
          <>
            <AccountTab />
            {may('users:manage') && (
              <div className='mt-6'>
                <UsersTab />
              </div>
            )}
          </>
        )}
        {activeTab === 'backup' && may('backup:restore') && (
          <BackupTab
            backupMessage={backupMessage}
            setBackupMessage={setBackupMessage}
          />
        )}
        {activeTab === 'testing' && may('data:wipe') && <TestingTab />}
        {activeTab === 'preferences' && <PreferencesTab />}
        {activeTab === 'audit' && <JarvisAuditTab />}
        {activeTab === 'jarvis' && may('ai:configure') && <JarvisAiTab />}
        {activeTab === 'security' && may('users:manage') && <ModuleSecurityTab />}
        {activeTab === 'print' && may('print:edit') && <PrintTab />}
        {activeTab === 'updates' && may('updates:install') && <UpdatesTab />}
      </Suspense>
      
        </div>
      </div>
    </div>
  );
};

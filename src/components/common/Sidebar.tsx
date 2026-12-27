/**
 * Sidebar.
 *
 * MATERIAL 3 NAVIGATION
 * The rail follows the M3 navigation drawer / navigation rail model:
 *
 * - ONE active signal: a tonal indicator pill (secondary-container) behind
 *   the destination, not the old plate + 3px bar + tint. In the collapsed
 *   rail the pill wraps the icon only (56x32); in the drawer it is the row.
 * - Solid surfaces: rows are transparent until hovered or selected - no
 *   frosted capsules, gradients or per-row shadows.
 * - Type roles: label-large for a destination, label-medium for a child and
 *   for group headers (muted), label-small for the footer.
 *
 * The visual system lives in `src/theme/rail.css` and reads the same `ds-*`
 * semantic tokens the panels do, so repointing one token moves the rail, the
 * header and the dashboard together.
 *
 * Two behaviours are unchanged on purpose: the collapsed rail and the mobile
 * bottom dock.
 *
 * `lg:static` + `lg:z-auto` on the rail are load-bearing, not cosmetic, and
 * tests/components/sidebarStacking.test.ts asserts them by name. It finds the
 * element by searching for the literal tag and then taking the NEXT className,
 * so that tag must not be spelled out in this file's prose either - a mention
 * of it up here makes the test read the scrim's class list instead and fail on
 * a class the rail genuinely carries.
 */
import React, { useState, useMemo, useRef } from 'react';
import '../../theme/rail.css';
import {
  useAppAuth, useAppBilling, useAppCases, useAppNotifications,
  useAppSettings, useAppUi, navActionFor,
} from '../../context/AppContext';
import { useMediaQuery } from './useMediaQuery';
import { useDialogBehavior } from './ui/useDialogBehavior';
import { can, deniedTooltip } from '../../services/permissions';
import { invoiceBalanceDue } from '../../services/financeDomain';
import { currentVersion } from '../../services/updateService';
import { REPORTS_NAV } from './financeTabs';
import { ConnectivityStatus } from './ConnectivityStatus';
import {
  LayoutDashboard,
  FolderKanban,
  Building2,
  Receipt,
  Printer,
  BarChart3,
  Bell,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  Activity,
  BookOpen,
  ChevronDown,
  Wallet,
} from 'lucide-react';

/**
 * View → permission now lives with the navigation guard in AppContext: the
 * rail is one caller among many (header, dashboard, notifications, Jarvis,
 * voice), and a map kept here could only ever gate the rail. The rail still
 * renders the disabled state, but it asks the same shared function.
 */

const SidebarInner: React.FC = () => {
  const { user } = useAppAuth();
  const { unreadCount } = useAppNotifications();
  const { overdueCount } = useAppCases();
  const { invoices } = useAppBilling();
  const { brandingSettings } = useAppSettings();
  const { currentView, setCurrentView, sidebarOpen, setSidebarOpen } = useAppUi();

  const [isCollapsed, setIsCollapsed] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  /* Below `lg` the rail is a DRAWER, and a drawer that is merely translated
     off-screen is still in the tab order and the accessibility tree. It gets
     `inert` while closed and real dialog behaviour (focus in, Tab trapped,
     Escape closes, focus restored) while open. At desktop widths the rail is
     always visible in flow, so none of this applies. */
  const isDesktop = useMediaQuery('(min-width: 1024px)', true);
  const drawerOpen = !isDesktop && sidebarOpen;
  const asideRef = useRef<HTMLElement>(null);
  useDialogBehavior(asideRef, drawerOpen, () => setSidebarOpen(false));

  /* Money still owed, not the denormalised `payment_status` — the same number
     the ledger badge and the invoice register read, so a credit note that
     clears an invoice drops it out of this count on its own. */
  /* Memoised: invoiceBalanceDue runs per invoice and the rail re-renders on
     every provider change, not just when the invoices move. */
  const unpaidInvoicesCount = useMemo(
    () => invoices.filter((i) => invoiceBalanceDue(i) > 0).length,
    [invoices],
  );

  interface NavItem {
    id: string;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: string;
    tone?: 'warn' | 'risk' | 'neutral';
    children?: { id: string; label: string; icon: React.FC<{ className?: string }> }[];
  }

  const navGroups = useMemo<{ groupTitle: string; items: NavItem[] }[]>(() => [
    {
      groupTitle: 'Workspace',
      items: [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        {
          id: 'cases',
          label: 'Dental Workstation',
          icon: FolderKanban,
          badge: overdueCount > 0 ? `${overdueCount}` : undefined,
          tone: 'warn',
        },
      ],
    },
    {
      groupTitle: 'Management',
      items: [
        { id: 'labs', label: 'Dental Clinics', icon: Building2 },
        {
          id: 'billing',
          label: 'Billing & Invoices',
          icon: Receipt,
          badge: unpaidInvoicesCount > 0 ? `${unpaidInvoicesCount}` : undefined,
          tone: 'neutral',
          children: [
            { id: 'billing', label: 'Payment Receive', icon: Receipt },
            { id: 'print-invoices', label: 'Print Invoices', icon: Printer },
          ],
        },
        { id: 'catalog', label: 'Price List & Catalog', icon: BookOpen },
        { id: 'expenses', label: 'Expenses', icon: Wallet },
      ],
    },
    {
      groupTitle: 'Insights',
      items: [
        {
          id: 'analytics',
          label: 'Analytics & Reports',
          icon: BarChart3,
          children: REPORTS_NAV.map((entry) => ({
            id: entry.id,
            label: entry.label,
            icon: entry.icon,
          })),
        },
        {
          id: 'notifications',
          label: 'System Inbox',
          icon: Bell,
          badge: unreadCount > 0 ? `${unreadCount}` : undefined,
          tone: 'risk',
        },
        { id: 'settings', label: 'System Settings', icon: Settings },
      ],
    },
  ], [overdueCount, unpaidInvoicesCount, unreadCount]);

  const go = (id: string) => {
    setCurrentView(id);
    setSidebarOpen(false);
  };

  return (
    <>
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
          className="fixed inset-0 bg-ds-inverse/40 z-40 lg:hidden transition-opacity duration-[280ms] [transition-timing-function:cubic-bezier(.32,.72,0,1)]"
        />
      )}

      {/* `lg:z-auto` is load-bearing, not cosmetic. At lg the rail is a plain
          flex sibling of <main>, but `z-50` still resolves for flex items even
          when `position: static` — so without this the rail painted OVER every
          full-page overlay mounted inside <main> (the case viewer is
          `fixed inset-0 z-40`), hiding its left column behind the nav. The
          drawer genuinely needs z-50 on mobile, where it is `fixed` over the
          backdrop; on desktop it is in flow and must not outrank modals. */}
      <aside
        ref={asideRef}
        data-collapsed={isCollapsed}
        /* `inert` is a boolean attribute, so React omits it when false. While
           closed on mobile it removes the whole drawer from the tab order and
           from assistive tech; at `lg` it is never applied. */
        inert={!isDesktop && !sidebarOpen}
        aria-hidden={!isDesktop && !sidebarOpen ? true : undefined}
        className={`ds-rail m3-nav fixed lg:static top-0 left-0 z-50 lg:z-auto h-screen shrink-0 flex flex-col will-change-[width,transform] motion-reduce:transition-none transition-[width,transform] duration-[280ms] [transition-timing-function:cubic-bezier(.32,.72,0,1)] ${
          isCollapsed ? 'w-[var(--ds-rail-w-collapsed)]' : 'w-[var(--ds-rail-w)]'
        } ${sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}`}
      >
        {/* Brand lockup + the rail's own controls. */}
        <div className="m3-nav__header">
          <button
            onClick={() => go('dashboard')}
            className="m3-nav__brand"
            title={brandingSettings.appName || 'Dental Lab'}
          >
            {brandingSettings.logoUrl ? (
              <img
                src={brandingSettings.logoUrl}
                alt={brandingSettings.appName}
                className="w-10 h-10 rounded-xl object-contain bg-ds-surface p-1 shrink-0"
              />
            ) : (
              <span className="ds-brand-mark" aria-hidden="true">
                <Activity className="w-[18px] h-[18px]" />
              </span>
            )}
            {!isCollapsed && (
              <span className="min-w-0">
                <span className="m3-nav__brand-name truncate">
                  {brandingSettings.appName || 'DENTAL LAB'}
                </span>
                <span className="m3-nav__brand-tagline truncate">
                  {brandingSettings.tagline ? brandingSettings.tagline.split('•')[0] : 'Lab Workstation'}
                </span>
              </span>
            )}
          </button>

          {/* No close (X) button: the drawer dismisses by its scrim, and a
              cross in the brand row read as a browser tab, not navigation. */}
          <button
            onClick={() => setIsCollapsed(!isCollapsed)}
            className="m3-iconbtn hidden lg:inline-flex"
            title={isCollapsed ? 'Expand navigation' : 'Collapse navigation'}
            aria-label={isCollapsed ? 'Expand navigation' : 'Collapse navigation'}
          >
            {isCollapsed ? <PanelLeftOpen className="w-[18px] h-[18px]" /> : <PanelLeftClose className="w-[18px] h-[18px]" />}
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto no-scrollbar pb-3" aria-label="Main navigation">
          {navGroups.map((group) => (
            <div key={group.groupTitle} className="m3-nav__group">
              <div className="m3-nav__group-label">{group.groupTitle}</div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const hasChildren = !!item.children?.length;
                const isParentActive = hasChildren && item.children!.some((c) => c.id === currentView);
                const isExpanded = expanded[item.id] ?? isParentActive;

                if (hasChildren) {
                  return (
                    <div key={item.id}>
                      <button
                        type="button"
                        onClick={() => setExpanded((e) => ({ ...e, [item.id]: !isExpanded }))}
                        aria-expanded={isExpanded}
                        aria-current={isParentActive ? 'page' : undefined}
                        title={isCollapsed ? item.label : undefined}
                        className="m3-nav__item"
                      >
                        <span className="m3-nav__indicator">
                          <Icon className={`m3-nav__icon ${isParentActive ? 'text-ds-accent' : ''}`} />
                        </span>
                        <span className="m3-nav__label">{item.label}</span>
                        <ChevronDown
                          className="m3-nav__chevron"
                          data-open={isExpanded}
                          aria-hidden="true"
                        />
                        {item.badge && (
                          <span className="m3-nav__badge" data-tone={item.tone ?? 'neutral'}>
                            {item.badge}
                          </span>
                        )}
                        {isCollapsed && item.badge && (
                          <span className="m3-nav__dot" data-tone={item.tone ?? 'neutral'} aria-hidden="true" />
                        )}
                      </button>
                      <div className="ds-disc-grid" data-open={isExpanded && !isCollapsed}>
                        <div className="min-h-0 overflow-hidden">
                          <div className="m3-nav__children">
                            {item.children!.map((child) => {
                              const ChildIcon = child.icon;
                              const childActive = currentView === child.id;
                              const childAction = navActionFor(child.id);
                              const childDisabled = !can(user, childAction as any);
                              return (
                                <button
                                  key={child.id}
                                  type="button"
                                  disabled={childDisabled}
                                  onClick={() => { if (!childDisabled) go(child.id); }}
                                  title={childDisabled ? deniedTooltip : undefined}
                                  aria-current={childActive ? 'page' : undefined}
                                  data-active={childActive}
                                  className="m3-nav__child"
                                >
                                  <ChildIcon className="m3-nav__icon m3-nav__icon--child" />
                                  <span className="truncate">{child.label}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }

                const isActive = currentView === item.id;
                const navAction = navActionFor(item.id);
                const disabled = !can(user, navAction as any);
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => { if (!disabled) go(item.id); }}
                    title={disabled ? deniedTooltip : (isCollapsed ? item.label : undefined)}
                    aria-current={isActive ? 'page' : undefined}
                    data-active={isActive}
                    className="m3-nav__item"
                  >
                    <span className="m3-nav__indicator">
                      <Icon className="m3-nav__icon" />
                    </span>
                    <span className="m3-nav__label">{item.label}</span>
                    {item.badge && (
                      <span className="m3-nav__badge" data-tone={item.tone ?? 'neutral'}>
                        {item.badge}
                      </span>
                    )}
                    {isCollapsed && item.badge && (
                      <span className="m3-nav__dot" data-tone={item.tone ?? 'neutral'} aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Version strip. In the collapsed rail this is the number alone - the
            app name is already the mark above it. */}
        <div className="m3-nav__footer">
          {isCollapsed ? (
            <span
              className="block text-center m3-nav__version text-[10px] text-ds-muted"
              title={`v${currentVersion()}`}
            >
              v{currentVersion()}
            </span>
          ) : (
            <div className="space-y-2">
              <ConnectivityStatus />
              <div className="m3-nav__footer-meta">
                <span className="truncate">{brandingSettings.appName || 'Dental Solutions'}</span>
                <span className="m3-nav__version">v{currentVersion()}</span>
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
};

export const Sidebar = React.memo(SidebarInner);

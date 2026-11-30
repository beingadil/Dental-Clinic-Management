import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { GlassSelect } from '../common/ui/GlassSelect';
import { auditRepo } from '../../db/repos';
import { Sliders, Lock, LockOpen, Save, Trash2, Play, RotateCcw, Sun, Moon, Monitor } from 'lucide-react';
import { isThemeMode, type ThemeMode } from '../../theme/theme';
import { useDashboardLayout, type DashboardDensity } from '../../components/dashboard/useDashboardLayout';
import { PANEL_KEYS } from '../../components/dashboard/panelRegistry';

/**
 * Application Defaults.
 *
 * The first pass migrated the surfaces but kept the old skeleton: a floating
 * label above every control, a bordered "Professional Settings" box inside the
 * card, a *second* card for dashboard layouts, and a large Jarvis block with its
 * own nested panel. That is card-inside-card-inside-card, and it is why the tab
 * read as sloppy no matter how the material was tuned.
 *
 * The rebuild is typographic rather than decorative: one panel, four named
 * sections separated by hairlines, and every control on one shared rhythm
 * (`.set-field` + the module-surface field shape). Nothing gained or lost on the
 * data side — every preference here is the same key, written through the same
 * `updateUserPreferences` call.
 *
 * The Jarvis / Groq block is gone from this tab on purpose. Voice behaviour is
 * not an application default, and Groq status had no control on it at all — just
 * a badge narrating whether a key existed somewhere else. AI settings live in
 * Settings → Jarvis AI, which is the single home for provider keys.
 */

/** Theme choices as a three-way segmented control, not a select: the point is
    that 'System' is a peer of Light and Dark, and a dropdown hides that. */
const THEME_OPTIONS: { value: ThemeMode; label: string; hint: string; Icon: React.ComponentType<{ className?: string }> }[] = [
  { value: 'light', label: 'Light', hint: 'Always light, regardless of the device setting.', Icon: Sun },
  { value: 'dark', label: 'Dark', hint: 'Always dark. Easier in a dim surgery or lab bay.', Icon: Moon },
  { value: 'system', label: 'System', hint: 'Follows this device\u2019s appearance, and switches with it.', Icon: Monitor },
];

const DENSITY_OPTIONS: { value: DashboardDensity; label: string; hint: string }[] = [
  { value: 'compact', label: 'Compact', hint: 'Tighter padding, smaller type — more panels above the fold' },
  { value: 'default', label: 'Default', hint: 'The standard dashboard density' },
  { value: 'roomy', label: 'Roomy', hint: 'Wider padding, larger type — easier reading, more scrolling' },
];

const Section: React.FC<{ title: string; hint?: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <section className="set-section">
    <header className="set-section-head">
      <h3 className="set-section-title">{title}</h3>
      {hint && <p className="set-section-hint">{hint}</p>}
    </header>
    <div className="set-section-body">{children}</div>
  </section>
);

const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <div className="set-field">
    <span className="set-label">{label}</span>
    {children}
    {hint && <p className="set-hint">{hint}</p>}
  </div>
);

/**
 * Dashboard layout preferences (Settings-owned keys).
 *
 * Density and the unlock switch live in UserPreferences; the layout registry is
 * owned by `useDashboardLayout`, and this card drives it through that hook
 * rather than re-implementing the registry over the raw repo blob. Two
 * hand-rolled copies of the read-modify-write is exactly how a saved layout
 * ended up being deleted by the next preference change.
 *
 * The unlock switch writes `dashboard_layout_id`: 'default' = locked (drag
 * disabled), anything else = unlocked for arranging.
 */
const DashboardLayoutSection: React.FC = () => {
  const { user, userPreferences, updateUserPreferences } = useApp();
  const userId = user?.id;
  const layout = useDashboardLayout(userId, PANEL_KEYS);
  // The lock is a UserPreferences field and lives in context state. It used to
  // be read back from the repo under a dotted `dashboard.layoutId` key that
  // nothing ever wrote, so the toggle re-rendered its "Locked" copy forever:
  // the click DID unlock (dashboard_layout_id changed), the label just never
  // saw it. Read the same field we write.
  const activeId = userPreferences?.dashboard_layout_id ?? 'default';
  const activeCustom = activeId !== 'default';

  const [newName, setNewName] = useState('');
  const [error, setError] = useState<string | null>(null);

  // The lock lives in UserPreferences and goes through context — writing the
  // repo directly here would be reverted by the settings domain's next merged
  // write, which only preserves the three dashboard.* keys it knows about.
  const toggleLock = () => {
    const next = activeCustom ? 'default' : 'custom';
    updateUserPreferences({ dashboard_layout_id: next });
    try { auditRepo.log({ actor: user?.name || 'Unknown', action: 'update', entity_type: 'settings', entity_id: 'dashboard_layout', entity_ref: 'Dashboard layout lock', notes: next === 'custom' ? 'Panel drag-and-drop unlocked' : 'Panel drag-and-drop locked', old_state: { layout: activeId }, new_state: { layout: next } }); } catch { /* audit is best-effort */ }
    setError(null);
  };

  const density = (userPreferences?.dashboard_density ?? 'default') as DashboardDensity;

  const saveLayout = () => {
    setError(null);
    const name = newName.trim();
    if (!name) { setError('Give the layout a name first.'); return; }
    if (name === 'default') { setError('"default" is reserved for the built-in layout.'); return; }
    if (layout.layouts[name]) { setError(`"${name}" already exists — apply it or pick another name.`); return; }
    if (!layout.saveNamed(name, density)) { setError('Sign in to save a layout.'); return; }
    // Activation goes through context (see toggleLock — direct repo writes of
    // this key get reverted by the next settings-domain merge).
    updateUserPreferences({ dashboard_layout_id: name });
    setNewName('');
  };

  /**
   * Switch the dashboard to a saved arrangement.
   *
   * Density is part of the snapshot, so applying a layout that was saved
   * "compact" restores compact too — otherwise the layout half-applies and the
   * user sees panels in an order they did not choose. The dashboard reads
   * density from UserPreferences, which is why it has to be written there.
   */
  const applyLayout = (name: string) => {
    const applied = layout.applyNamed(name);
    if (applied === null) { setError(`"${name}" could not be applied.`); return; }
    updateUserPreferences({ dashboard_layout_id: name, dashboard_density: applied });
    setError(null);
  };

  /** Back to the built-in canonical order and no manual arrangement. */
  const applyDefault = () => {
    layout.applyNamed('default');
    updateUserPreferences({ dashboard_layout_id: 'default' });
    setError(null);
  };

  const names = Object.keys(layout.layouts).sort((a, b) => a.localeCompare(b));

  return (
    <Section
      title="Dashboard layout"
      hint="Panel density and saved arrangements. The choice is saved per operator."
    >
      <div className="set-grid">
        <Field label="Panel density" hint={DENSITY_OPTIONS.find((d) => d.value === density)?.hint}>
          <GlassSelect
            value={userPreferences?.dashboard_density || 'default'}
            onChange={(v) => updateUserPreferences({ dashboard_density: v as DashboardDensity })}
            ariaLabel="Dashboard density"
            className="w-full p-2.5 text-xs font-bold"
            options={DENSITY_OPTIONS.map((d) => ({ value: d.value, label: d.label }))}
          />
        </Field>

        <Field
          label="Panel reordering"
          hint={activeCustom ? 'Unlocked — drag panels by their cards on the dashboard.' : 'Locked — unlock to drag panels into a manual order.'}
        >
          <button
            type="button"
            onClick={toggleLock}
            className={`set-btn ${activeCustom ? 'set-btn-ghost' : 'set-btn-primary'}`}
          >
            {activeCustom ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
            {activeCustom ? 'Freeze arrangement' : 'Unlock arranging'}
          </button>
        </Field>
      </div>

      <div className="set-inset space-y-3">
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={newName}
            onChange={(e) => { setNewName(e.target.value); setError(null); }}
            placeholder="Layout name (e.g. Morning review)"
            aria-label="New layout name"
            className="set-input flex-1"
          />
          <button type="button" onClick={saveLayout} className="set-btn set-btn-ghost shrink-0">
            <Save className="w-3.5 h-3.5" /> Save current
          </button>
        </div>

        {error && <p className="text-[11px] font-semibold text-rose-700">{error}</p>}

        {names.length > 0 && (
          <div>
            {names.map((n) => (
              <div key={n} className="set-row">
                <span className="text-xs font-bold text-ds-ink truncate">
                  {n}
                  {activeId === n && <span className="ml-1.5 text-[10px] font-semibold text-ds-muted">active</span>}
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => applyLayout(n)}
                    title={`Apply layout "${n}"`}
                    aria-label={`Apply layout ${n}`}
                    className="set-icon-btn"
                  >
                    <Play className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => { layout.deleteNamed(n); setError(null); }}
                    title={`Delete layout "${n}"`}
                    aria-label={`Delete layout ${n}`}
                    className="set-icon-btn set-icon-btn-risk"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={applyDefault}
          disabled={activeId === 'default'}
          className="set-btn set-btn-quiet disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <RotateCcw className="w-3.5 h-3.5" /> Use built-in order
        </button>
      </div>
    </Section>
  );
};

export const PreferencesTab: React.FC = () => {
  const { userPreferences, updateUserPreferences } = useApp();
  const themeMode: ThemeMode = isThemeMode(userPreferences?.theme_mode) ? userPreferences.theme_mode : 'system';

  return (
    <div className="ms-panel p-6">
      <header className="set-tab-head">
        <span className="set-tab-icon">
          <Sliders className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h2 className="set-tab-title">Application Defaults</h2>
          <p className="set-tab-sub">
            Production defaults, presentation and regional formats. Every change applies at once and is saved per operator.
          </p>
        </div>
      </header>

      <div className="set-stack">
        <Section title="Production" hint="What a new case starts with, and what the app does with finished work.">
          <div className="set-grid">
            <Field label="Default turnaround" hint="Days added to a new case's delivery date.">
              <input
                type="number"
                min="1"
                max="30"
                value={userPreferences?.default_turnaround_days || 5}
                onChange={(e) => updateUserPreferences({ default_turnaround_days: Number(e.target.value) })}
                className="set-input"
              />
            </Field>

            <Field label="Auto-archive delivered cases" hint="Archives delivered jobs older than 30 days on startup.">
              <GlassSelect
                value={userPreferences?.auto_archive_completed_cases === false ? 'false' : 'true'}
                onChange={(v) => updateUserPreferences({ auto_archive_completed_cases: v === 'true' })}
                ariaLabel="Auto-archive completed cases"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'true', label: 'Enabled — archive after 30 days' },
                  { value: 'false', label: 'Disabled — keep until archived manually' },
                ]}
              />
            </Field>

            <Field label="Auto-save voucher log" hint="Logs every printed job slip to the voucher registry.">
              <GlassSelect
                value={userPreferences?.auto_print_job_slips ? 'true' : 'false'}
                onChange={(v) => updateUserPreferences({ auto_print_job_slips: v === 'true' })}
                ariaLabel="Auto-save voucher log"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'true', label: 'Enabled — log on print' },
                  { value: 'false', label: 'Disabled — manual prompt only' },
                ]}
              />
            </Field>
          </div>
        </Section>

        <Section title="Appearance" hint="Applies to this device immediately; printed documents are never scaled.">
          <div className="set-grid">
            <Field label="Theme" hint={THEME_OPTIONS.find((t) => t.value === themeMode)?.hint}>
              <div className="set-seg" role="radiogroup" aria-label="Theme">
                {THEME_OPTIONS.map(({ value, label, Icon }) => {
                  const active = themeMode === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-active={active ? 'true' : undefined}
                      onClick={() => updateUserPreferences({ theme_mode: value })}
                      className="set-seg-btn"
                    >
                      <Icon className="w-3.5 h-3.5" />
                      {label}
                    </button>
                  );
                })}
              </div>
            </Field>

            <Field label="Interface zoom" hint="Scales the whole interface, never the printed page.">
              <GlassSelect
                value={String(userPreferences?.ui_zoom || 1)}
                onChange={(v) => updateUserPreferences({ ui_zoom: Number(v) })}
                ariaLabel="Interface zoom"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: '0.85', label: 'Smaller (85%)' },
                  { value: '1', label: 'Default (100%)' },
                  { value: '1.1', label: 'Larger (110%)' },
                  { value: '1.25', label: 'Largest (125%)' },
                ]}
              />
            </Field>
          </div>
        </Section>

        <Section title="Regional formats" hint="How dates, amounts and timestamps are printed and shown.">
          <div className="set-grid">
            <Field label="Date format">
              <GlassSelect
                value={userPreferences?.date_format || 'DD/MM/YYYY'}
                onChange={(v) => updateUserPreferences({ date_format: v as any })}
                ariaLabel="Date format"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'DD/MM/YYYY', label: 'DD/MM/YYYY (31/12/2026)' },
                  { value: 'MM/DD/YYYY', label: 'MM/DD/YYYY (12/31/2026)' },
                  { value: 'YYYY-MM-DD', label: 'YYYY-MM-DD (2026-12-31)' },
                ]}
              />
            </Field>

            <Field label="Number format">
              <GlassSelect
                value={userPreferences?.number_format || '1,000.00'}
                onChange={(v) => updateUserPreferences({ number_format: v as any })}
                ariaLabel="Number format"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: '1,000.00', label: '1,000.00 (comma thousands, dot decimal)' },
                  { value: '1.000,00', label: '1.000,00 (dot thousands, comma decimal)' },
                ]}
              />
            </Field>

            <Field label="Time zone">
              <GlassSelect
                value={userPreferences?.time_zone || 'local'}
                onChange={(v) => updateUserPreferences({ time_zone: v })}
                ariaLabel="Time zone"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'local', label: 'Local (device time zone)' },
                  { value: 'Asia/Karachi', label: 'Asia/Karachi (PKT, UTC+5)' },
                  { value: 'Asia/Dubai', label: 'Asia/Dubai (GST, UTC+4)' },
                  { value: 'Europe/London', label: 'Europe/London (GMT/BST)' },
                  { value: 'America/New_York', label: 'America/New_York (EST/EDT)' },
                  { value: 'UTC', label: 'UTC' },
                ]}
              />
            </Field>
          </div>
        </Section>

        <Section title="System" hint="Background housekeeping this device performs while the app is open.">
          <div className="set-grid">
            <Field label="Auto-backup interval" hint="Snapshots are written to the local database, not to a cloud service.">
              <GlassSelect
                value={String(userPreferences?.auto_backup_interval_min ?? 0)}
                onChange={(v) => updateUserPreferences({ auto_backup_interval_min: Number(v) })}
                ariaLabel="Auto-backup interval"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: '0', label: 'Off (manual only)' },
                  { value: '15', label: 'Every 15 minutes' },
                  { value: '30', label: 'Every 30 minutes' },
                  { value: '60', label: 'Every hour' },
                  { value: '1440', label: 'Daily' },
                ]}
              />
            </Field>
          </div>
        </Section>

        {/* The section header carries the icon on the tab, so this one does not
            repeat a panel: it is a section like the four above, and the layout
            list sits on an inset inside it. */}
        <DashboardLayoutSection />
      </div>
    </div>
  );
};

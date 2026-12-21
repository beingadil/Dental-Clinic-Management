import {
  DentalCase, DentalLab, CaseType, Invoice, AppNotification, CaseTemplate,
  LabContact, LabAddress, LabPricingOverride, LabReview, DoctorPreferredLab,
  UserPreferences, BrandingSettings, SavedVoucher, AdvancePayment,
  AccountAdjustment, JournalEntry, AuditEvent, ReconciliationItem,
  CaseAttachment, CaseNote, UserProfile, QcInspection,
} from '../../types';
import type { UserRow } from '../../db/repos';
import { usersRepo, sessionsRepo, caseTypesRepo, auditRepo, userClinicsRepo, userPermissionsRepo } from '../../db/repos';
import { ROLE_BASELINE, ALL_ACTIONS, DESTRUCTIVE_ACTIONS, roleBaselineFor, setCustomRoleBaseline, can, deniedTooltip } from '../../services/permissions';
import { rolesRepo } from '../../db/repos';
import { isDatabaseReady, getDatabase } from '../../db/core';
import { getTodayStr } from '../../utils/dateUtils';
import { hashPassword, needsRehash, verifyPassword } from '../../db/crypto';
import { INITIAL_USER_PREFERENCES, INITIAL_CASE_TYPES } from '../../data/initialData';
import { getClinicalSpecs } from '../../services/clinicalSpecsService';
import { backoffWaitMs, passwordProblem, recordAttempt } from './loginBackoff';
import { DEFAULT_BRANDING_SETTINGS } from '../../db/defaults';
import { currentDek, ensureUserKey, lockAtRest, rewrapAtRest, unlockAtRest } from '../../db/atRestSession';
import { migrateToEncryptedAtRest } from '../../db/atRestMigration';
import { loadAuthIndex } from '../../db/authIndexStore';
import { nextAuditId } from '../../services/transactionDomain';
import { isAtRestEnabled } from '../../db/atRestPolicy';
import { loadSyncConfig } from '../../services/syncSettings';
import { clearSafetySnapshot } from '../../services/safetySnapshotStore';

/**
 * D3 / DATA-16 — the tables a full wipe has to delete explicitly, because the
 * collection sync does not own them: the write-through rebuild that follows a
 * wipe only re-INSERTs the collections it does own, so anything listed here
 * would otherwise survive a wipe that claims to leave a blank slate.
 *
 * Beyond the UI configuration tables (chairside appointments, notification
 * config, email templates) this covers every residual with no React owner:
 * - money-adjacent history: partner commission payouts, month closes, and the
 *   person directory the commission rates hang off;
 * - authority: session tokens, roles, per-user permissions and clinic scope;
 * - operational state: document-number counters, print templates and per-user
 *   preferences.
 * Each of these is either a copy of the previous clinic's data or a live
 * credential; a reset that leaves them keeps the old database recoverable
 * from the same file (the audit's DATA-16).
 *
 * `branding` is deliberately absent: setting its state above persists the
 * default through its own effect (useSettingsDomain).
 *
 * The service catalog (`case_types`) and the clinical spec tables
 * (clinical_materials / clinical_prep_types / shade_guides / implant_brands)
 * are deliberately ABSENT too. They are clinic configuration, not business
 * data: a reset that deleted the price list and the material/prep references
 * left the Catalog and the Odontogram empty until the next app start, and the
 * operator had to rebuild a working catalog from memory to price a case. A
 * reset restores the shipped defaults (see `restoreConfigAfterReset`) instead.
 */
export const WIPE_EXPLICIT_TABLES = [
  'chairside_appointments',
  'notification_config',
  'email_templates',
  /* Payouts BEFORE persons: commission_payouts.person_id is ON DELETE
     RESTRICT, so the partner directory cannot go first. */
  'commission_payouts',
  'persons',
  'month_closes',
  'sessions',
  'roles',
  'user_permissions',
  'user_clinics',
  'user_preferences',
  'doc_sequences',
  'print_templates',
] as const;

/**
 * Auth + user management + backup/restore/wipe orchestration extracted from
 * AppContext (audit F2 continuation). Receives the raw state it must touch;
 * exposes the exact same function surface AppContext offered before, so the
 * context value and every consumer stay unchanged.
 */
export function useAuthDomain(deps: {
  user: UserProfile | null;
  setUser: React.Dispatch<React.SetStateAction<UserProfile | null>>;
  users: UserProfile[];
  setUsers: React.Dispatch<React.SetStateAction<UserProfile[]>>;
  setCurrentView: (view: 'dashboard' | 'cases' | 'labs' | 'billing' | 'print-invoices' | 'catalog' | 'analytics' | 'inbox' | 'settings') => void;
  loginBackoffState: React.MutableRefObject<Map<string, { count: number; lastFail: number; until: number }>>;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  genId: (prefix: string) => string;
  /**
   * Called after the one-time encryption migration when some active accounts
   * have no key for the database yet: the shell must tell the administrator
   * before the dialog may close.
   */
  onAtRestMigration: (accounts: { id: string; name: string; username: string }[]) => void;
  // Backup/restore/wipe need every collection's raw state.
  snapshot: {
    cases: DentalCase[]; labs: DentalLab[]; caseTypes: CaseType[]; invoices: Invoice[];
    notifications: AppNotification[]; templates: CaseTemplate[]; labContacts: LabContact[];
    labAddresses: LabAddress[]; pricingOverrides: LabPricingOverride[]; labReviews: LabReview[];
    doctorPreferences: DoctorPreferredLab[]; userPreferences: UserPreferences; caseAttachments: Record<string, CaseAttachment[]>;
    caseNotes: Record<string, CaseNote[]>; brandingSettings: BrandingSettings; savedVouchers: SavedVoucher[];
    advancePayments: AdvancePayment[]; accountAdjustments: AccountAdjustment[];
    journalEntries: JournalEntry[]; auditEvents: AuditEvent[]; reconciliationItems: ReconciliationItem[]; users: UserProfile[];
    qcInspections: QcInspection[];
  };
  setCases: React.Dispatch<React.SetStateAction<DentalCase[]>>;
  setLabs: React.Dispatch<React.SetStateAction<DentalLab[]>>;
  setCaseTypes: React.Dispatch<React.SetStateAction<CaseType[]>>;
  setInvoices: React.Dispatch<React.SetStateAction<Invoice[]>>;
  setAdvancePayments: React.Dispatch<React.SetStateAction<AdvancePayment[]>>;
  setAccountAdjustments: React.Dispatch<React.SetStateAction<AccountAdjustment[]>>;
  setJournalEntries: React.Dispatch<React.SetStateAction<JournalEntry[]>>;
  setAuditEvents: React.Dispatch<React.SetStateAction<AuditEvent[]>>;
  setReconciliationItems: React.Dispatch<React.SetStateAction<ReconciliationItem[]>>;
  setNotifications: React.Dispatch<React.SetStateAction<AppNotification[]>>;
  setTemplates: React.Dispatch<React.SetStateAction<CaseTemplate[]>>;
  setLabContacts: React.Dispatch<React.SetStateAction<LabContact[]>>;
  setLabAddresses: React.Dispatch<React.SetStateAction<LabAddress[]>>;
  setPricingOverrides: React.Dispatch<React.SetStateAction<LabPricingOverride[]>>;
  setLabReviews: React.Dispatch<React.SetStateAction<LabReview[]>>;
  setDoctorPreferences: React.Dispatch<React.SetStateAction<DoctorPreferredLab[]>>;
  setUserPreferences: React.Dispatch<React.SetStateAction<UserPreferences>>;
  setBrandingSettings: React.Dispatch<React.SetStateAction<BrandingSettings>>;
  setSavedVouchers: React.Dispatch<React.SetStateAction<SavedVoucher[]>>;
  setCaseAttachments: React.Dispatch<React.SetStateAction<Record<string, CaseAttachment[]>>>;
  setCaseNotes: React.Dispatch<React.SetStateAction<Record<string, CaseNote[]>>>;
  setQcInspections: React.Dispatch<React.SetStateAction<QcInspection[]>>;
  // Re-runs the integrity self-check after a reset, so money rows the reset
  // failed to clear are reported instead of quietly surviving (AppContext).
  refreshIntegrityReport: () => void;
}) {
  const {
    user, setUser, users, setUsers, setCurrentView, loginBackoffState, showToast, genId, snapshot,
    onAtRestMigration,
    setCases, setLabs, setCaseTypes, setInvoices, setAdvancePayments, setAccountAdjustments,
    setJournalEntries, setAuditEvents, setReconciliationItems, setNotifications, setTemplates,
    setLabContacts, setLabAddresses, setPricingOverrides, setLabReviews, setDoctorPreferences,
    setUserPreferences, setBrandingSettings, setSavedVouchers, setCaseAttachments, setCaseNotes,
    setQcInspections, refreshIntegrityReport,
  } = deps;

  const dbWrite = (fn: () => void): void => {
    if (!isDatabaseReady()) return;
    try {
      fn();
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error('[cutover] DB write failed:', e?.message || e);
    }
  };

  function safeRemoveItem(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage unavailable — nothing to clean */
    }
  }

  /**
   * Deletes the desktop `.bak` copies of the database (DATA-16).
   *
   * The rotation backups, the updater's pre-update safety copy and the
   * pre-migration copy are full copies of the clinic being erased: a factory
   * reset that leaves them keeps the old data one file rename away. The shell
   * owns those paths, so this asks it; the web build has nothing to ask.
   */
  function purgeDesktopBackups(): void {
    try {
      if (typeof window === 'undefined') return;
      const api = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: (cmd: string) => Promise<unknown> } }).__TAURI_INTERNALS__;
      if (!api || typeof api.invoke !== 'function') return;
      void api.invoke('backup_purge_all').catch(() => { /* best effort: never block the reset */ });
    } catch {
      /* not on desktop */
    }
  }

  /**
   * Durable record of a security event (AUTH-13).
   *
   * Unlike the best-effort audit lines next to user edits, a failure here is
   * reported: these are the events an investigator needs after a restart, and
   * a silently swallowed write is exactly how they go missing.
   */
  const logSecurityEvent = (event: Parameters<typeof auditRepo.log>[0]): void => {
    try {
      auditRepo.log(event);
    } catch (err: any) {
      // eslint-disable-next-line no-console
      console.error('[audit] security event was not recorded:', event.action, err?.message || err);
    }
  };

  /**
   * Session hygiene (audit S5): a privilege change — role, super-admin flag,
   * a password reset or disabling the account — must invalidate tokens minted
   * under the old authority. Deleting the rows covers every session; for the
   * signed-in user the cached token goes too, so AppContext's session effect
   * mints a fresh one instead of leaving a token that no longer resolves to a
   * session row. A self-service password change drops the token without
   * re-minting, which simply means the operator re-authenticates after the
   * next restart. The revocation itself is a security event, so it is
   * recorded durably (AUTH-13).
   */
  const revokeSessions = (userId: string): void => {
    try {
      if (!isDatabaseReady()) return;
      sessionsRepo.deleteForUser(userId);
      logSecurityEvent({
        actor: user?.username || 'System',
        action: 'auth.sessions_revoked',
        entity_type: 'user',
        entity_id: userId,
        entity_ref: users.find((u) => u.id === userId)?.username || userId,
      });
      if (user?.id === userId) {
        safeRemoveItem('dsw_session_token');
        try { sessionStorage.removeItem('dsw_session_token'); } catch { /* storage unavailable */ }
      }
    } catch {
      /* session hygiene must never block the edit itself */
    }
  };

  // ────────────────────────────────────────────── auth + user management

  /**
   * Refuse an account-administration call the signed-in user is not allowed
   * to make. The Settings tab is already hidden without `users:manage`, but a
   * UI gate is not a boundary - any script running in the webview can call
   * these context functions directly.
   */
  const requireUserAdmin = (): boolean => {
    if (can(user, 'users:manage')) return true;
    showToast(deniedTooltip, 'error');
    return false;
  };

  // First-run admin provisioning (hashed like any other user)
  const createInitialAdmin = async (name: string, username: string, password: string): Promise<void> => {
    if (!isDatabaseReady()) return;
    /* First-run provisioning, not a back door: once an administrator exists,
       any caller that reaches this function must not be able to mint another
       one without authenticating. */
    if (usersRepo.all().some((u: any) => u.is_super_admin)) {
      showToast('An administrator already exists - sign in instead.', 'error');
      return;
    }
    if (!password || password.length < 8) {
      showToast('Choose a password of at least 8 characters for the administrator account', 'error');
      return;
    }
    const id = genId('usr');
    const hash = await hashPassword(password);
    // Local account identifier: no lab domain or identity is assumed or leaked.
    const email = `${username}@localhost`;
    dbWrite(() =>
      usersRepo.insert({
        id,
        username,
        email,
        name,
        role: 'Super Admin',
        password_hash: hash,
        password_salt: hash.split('$')[2] ?? '',
        is_super_admin: 1,
      }),
    );
    setUsers((prev) => [
      ...prev,
      { id, username, email, name, role: 'Super Admin' as const, isSuperAdmin: true, created_at: getTodayStr() },
    ]);
    /* First-run provisioning is a security event like any other account
       creation: record it durably (AUTH-13), but only once the row exists -
       dbWrite swallows a failed insert and an audit line must not claim an
       account that was never created. */
    if (isDatabaseReady() && usersRepo.byId(id)) {
      logSecurityEvent({
        actor: username,
        action: 'user.created',
        entity_type: 'user',
        entity_id: id,
        entity_ref: username,
        new_state: { role: 'Super Admin', is_super_admin: true, username, source: 'first-run' },
      });
    }
    /* The password just typed is the only plaintext copy that will ever
       exist: wrap the data key for this administrator NOW, or the database
       they are about to create could never be opened again. */
    await ensureUserKey(id, username, password);
  };

  /**
   * One-time quarantine scrub (AUTH-12).
   *
   * `legacy_backup` keeps the raw record of anything the legacy importer
   * could not import - and a user record is kept with its plaintext
   * password. The table lives in the database and therefore in every
   * restored copy, so a rejected credential would outlive the migration
   * forever. Sign-in is the moment the database is unlocked and the boot
   * migration has already run: the records are kept (the report still points
   * at them), only credential fields are removed.
   */
  const scrubLegacyBackupCredentials = (): void => {
    if (!isDatabaseReady()) return;
    const SECRET_FIELDS = ['password', 'password_hash', 'password_salt', 'pin', 'secret', 'token'];
    try {
      const db = getDatabase();
      const rows = db.all<{ table_name: string; record_id: string; record_json: string }>(
        'SELECT table_name, record_id, record_json FROM legacy_backup',
      );
      for (const row of rows) {
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(row.record_json);
        } catch {
          continue; // not JSON we wrote - leave it untouched
        }
        if (!record || typeof record !== 'object') continue;
        let changed = false;
        for (const field of SECRET_FIELDS) {
          if (field in record) {
            delete record[field];
            changed = true;
          }
        }
        if (changed) {
          db.run('UPDATE legacy_backup SET record_json = ? WHERE table_name = ? AND record_id = ?', [
            JSON.stringify(record),
            row.table_name,
            row.record_id,
          ]);
        }
      }
    } catch (err: any) {
      // eslint-disable-next-line no-console
      console.error('[auth] legacy quarantine could not be scrubbed:', err?.message || err);
    }
  };

  // Authentication & User Management Methods (async — PBKDF2 verification)
  const login = async (usernameOrEmail: string, passwordAttempt: string, rememberMe = false): Promise<boolean> => {
    const cleanInput = usernameOrEmail.trim().toLowerCase();

    /* One bucket per ACCOUNT, however it was typed: 'admin' and
       'admin@localhost' used to be separate buckets for one user, so
       alternating identifiers doubled the guesses. The store is persisted,
       so a reload no longer resets the lockout either. */
    const backoffKey = (() => {
      if (!isDatabaseReady()) return `id:${cleanInput}`;
      const row = cleanInput.includes('@')
        ? usersRepo.byEmail(cleanInput)
        : usersRepo.byUsername(cleanInput);
      return row ? `user:${row.id}` : `id:${cleanInput}`;
    })();

    // Brute-force backoff: 5 rapid failures per account trigger a 30s
    // enforced wait (doubling, capped). Purely local — the attacker is
    // someone at the keyboard; the goal is making online guessing impractical
    // without locking out the legitimate operator forever.
    const waitMs = backoffWaitMs(loginBackoffState.current, backoffKey);
    if (waitMs > 0) {
      showToast(`Too many failed attempts — try again in ${Math.ceil(waitMs / 1000)}s`, 'error');
      return false;
    }

    /* Remember me now only remembers the username: the session token lives in
       sessionStorage, and a reload starts locked at the sign-in screen - there
       is no longer a session to restore across restarts. */
    if (rememberMe) {
      try { localStorage.setItem('dsw_remember_user', usernameOrEmail.trim()); } catch (e) {}
    } else {
      try { localStorage.removeItem('dsw_remember_user'); } catch (e) {}
    }

    let authenticatedUser: UserProfile | null = null;

    // ── Credential verification against SQLite (hashed; the plaintext backdoor is removed) ──
    if (isDatabaseReady()) {
      const row = cleanInput.includes('@')
        ? usersRepo.byEmail(cleanInput)
        : usersRepo.byUsername(cleanInput);
      if (row) {
        if (!row.is_active) {
          try {
            auditRepo.log({
              actor: row.username,
              action: 'auth.login.failed',
              entity_type: 'user',
              entity_id: row.id,
              entity_ref: row.username,
              reason: 'inactive_account',
              notes: 'Login denied - account is disabled.',
            });
          } catch { /* audit is best-effort */ }
        } else if (await verifyPassword(passwordAttempt, row.password_hash)) {
          /* The hash proved who they are; the index proves they can open the
             database. A legacy install has no entry yet - this password is
             exactly what is needed to create one - but an entry that does not
             open means the session must stay locked.

             Skipped entirely while at-rest sealing is off, unless two-way
             sync is configured (it seals its packages with the same key):
             unwrapping runs PBKDF2 at 600k iterations and would make every
             login pay for a lock the operator turned off. */
          const needDataKey = isAtRestEnabled() || loadSyncConfig().enabled;
          if (needDataKey) {
            const atRest = await unlockAtRest(row.username, passwordAttempt);
            if (atRest === 'wrong-password') return false;
            /* 'no-key' succeeds only when the index is empty (a new install) or
               a key is already in memory; otherwise this account has no way to
               open the database and the sign-in is refused rather than opening
               a second, orphaned data key. */
            if (atRest === 'no-key' && !(await ensureUserKey(row.id, row.username, passwordAttempt))) {
              return false;
            }
          }
          /* First sign-in after the update: seal the plaintext file. This runs
             while the password is in hand (the only moment the key can be
             wrapped) and a failure REFUSES the sign-in - letting autosave
             encrypt without the verified envelope is exactly the loss this
             migration exists to prevent.

             Only when at-rest sealing is enabled: with the policy off the
             database is meant to stay plaintext, and sealing it here would
             re-introduce the password stage on every boot. */
          try {
            if (isAtRestEnabled() && (await migrateToEncryptedAtRest()) === 'migrated') {
              const index = await loadAuthIndex();
              const keyed = new Set((index?.entries ?? []).map((e) => e.userId));
              const accounts = (usersRepo.all() as UserRow[])
                .filter((u) => u.is_active && u.id !== row.id && !keyed.has(u.id))
                .map((u) => ({ id: u.id, name: u.name, username: u.username }));
              if (accounts.length > 0) onAtRestMigration(accounts);
            }
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : 'Your database was not encrypted - nothing was changed.',
              'error',
            );
            lockAtRest();
            return false;
          }
          /* AUTH-12: the quarantine table may hold raw legacy records with
             plaintext passwords. Cleaned here because this is when the
             database is unlocked and the boot migration has already run. */
          scrubLegacyBackupCredentials();
          /* Upgrade a hash made with an older (cheaper) cost now that the
             password proved correct - the only moment it can be replaced
             without asking the user for anything. A failed upgrade must never
             fail the login. */
          if (needsRehash(row.password_hash)) {
            try {
              const upgraded = await hashPassword(passwordAttempt);
              usersRepo.update(row.id, {
                password_hash: upgraded,
                password_salt: upgraded.split('$')[2] ?? '',
              });
            } catch { /* keep the old hash; the login itself succeeded */ }
          }
          authenticatedUser = {
            id: row.id,
            username: row.username,
            email: row.email,
            name: row.name,
            role: row.role as UserProfile['role'],
            isSuperAdmin: !!row.is_super_admin,
            is_active: !!row.is_active,
            clinic_ids: userClinicsRepo.idsForUser(row.id),
            permissions: (() => {
              if (row.is_super_admin) return ROLE_BASELINE['Super Admin'];
              // Custom-role baselines live in the roles table; register before lookup.
              try { rolesRepo.all().forEach((r) => { if (!r.is_system) setCustomRoleBaseline(r.name, r.permissions); }); } catch { /* best-effort */ }
              let perms = userPermissionsRepo.forUser(row.id);
              if (!perms.length && !userPermissionsRepo.exists(row.id)) {
                const baseline = roleBaselineFor(row.role);
                if (baseline.length) { try { userPermissionsRepo.setForUser(row.id, baseline); } catch {} perms = baseline; }
              }
              return perms;
            })(),
            created_at: row.created_at,
          };
          try {
            auditRepo.log({
              actor: row.username,
              action: 'auth.login',
              entity_type: 'user',
              entity_id: row.id,
              entity_ref: row.username,
              new_state: { role: row.role, is_super_admin: !!row.is_super_admin },
            });
          } catch { /* audit is best-effort */ }
        } else {
          try {
            auditRepo.log({
              actor: row.username,
              action: 'auth.login.failed',
              entity_type: 'user',
              entity_id: row.id,
              entity_ref: row.username,
              reason: 'invalid_password',
            });
          } catch { /* audit is best-effort */ }
        }
      } else {
        try {
          auditRepo.log({
            actor: cleanInput,
            action: 'auth.login.failed',
            entity_type: 'user',
            entity_id: 'unknown',
            entity_ref: cleanInput,
            reason: 'unknown_identity',
          });
        } catch { /* audit is best-effort */ }
      }
    }

    if (authenticatedUser) {
      recordAttempt(loginBackoffState.current, backoffKey, true);
      setUser(authenticatedUser);
      // A fresh sign-in is never locked: the flag belongs to the previous
      // operator's window (see LockScreen).
      try { sessionStorage.removeItem('dsw_locked'); } catch { /* storage unavailable */ }

      // Role-based routing
      if (authenticatedUser.role === 'Clinic Entry Manager') {
        setCurrentView('cases');
      } else if (authenticatedUser.role === 'Audit Checker') {
        setCurrentView('analytics');
      } else {
        setCurrentView('dashboard');
      }
      showToast(`Welcome back, ${authenticatedUser.name}!`, 'success');
      return true;
    }

    // The policy lives in ./loginBackoff, not inline: one implementation,
    // one test target, and now one persisted store shared by every prompt.
    const lockedMs = recordAttempt(loginBackoffState.current, backoffKey, false);
    if (lockedMs > 0) {
      showToast(`Too many failed attempts — locked for ${Math.ceil(lockedMs / 1000)}s`, 'error');
    }
    return false;
  };

  const logout = () => {
    // Sign-out is a security event: record who left before the identity is
    // cleared (AUTH-13).
    if (user) {
      logSecurityEvent({
        actor: user.username,
        action: 'auth.logout',
        entity_type: 'user',
        entity_id: user.id,
        entity_ref: user.username,
      });
    }
    // The data key dies with the session: a signed-out window must not keep
    // the database readable in memory.
    lockAtRest();
    setUser(null);
    localStorage.removeItem('dsw_auth_user');
    localStorage.removeItem('dsw_user');
    try { sessionStorage.removeItem('dsw_locked'); } catch { /* storage unavailable */ }
  };

  const addUser = async (newUser: Omit<UserProfile, 'id' | 'created_at'>): Promise<UserProfile | undefined> => {
    if (!requireUserAdmin()) return;
    const pwProblem = passwordProblem(newUser.password);
    if (pwProblem) {
      showToast(`${pwProblem} to create a user`, 'error');
      return;
    }
    const created_at = getTodayStr();
    const id = genId('usr');
    const hash = await hashPassword(newUser.password!);

    dbWrite(() =>
      usersRepo.insert({
        id,
        username: newUser.username,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
        password_hash: hash,
        password_salt: hash.split('$')[2] ?? '',
        is_super_admin: newUser.isSuperAdmin ? 1 : 0,
        created_at,
      }),
    );

    /* Same data key as the administrator creating them: the new account has
       to open the database on its first sign-in. */
    await ensureUserKey(id, newUser.username, newUser.password!);

    // RBAC v3: the add-user form (or API caller) supplies the ticked set
    // explicitly. Destructive actions can never be seeded onto a non-Super
    // account; role baseline applies only when no explicit array was passed.
    const isSuper = !!newUser.isSuperAdmin || newUser.role === 'Super Admin';
    const seedPerms = isSuper
      ? ROLE_BASELINE['Super Admin']
      : (Array.isArray(newUser.permissions)
          ? Array.from(new Set(newUser.permissions)).filter((a) => !DESTRUCTIVE_ACTIONS.has(a))
          : roleBaselineFor(newUser.role));
    try { userPermissionsRepo.setForUser(id, seedPerms, isSuper ? [] : ALL_ACTIONS); } catch { /* best-effort */ }

    const createdUser: UserProfile = { ...newUser, id, created_at, isSuperAdmin: false, password: undefined, permissions: seedPerms };
    setUsers((prev) => [...prev, createdUser]);
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'user.created',
        entity_type: 'user',
        entity_id: id,
        entity_ref: newUser.username,
        new_state: {
          role: newUser.role,
          is_super_admin: !!newUser.isSuperAdmin,
          username: newUser.username,
          email: newUser.email,
        },
      });
      setAuditEvents((prev) => [
        {
          id: nextAuditId(),
          timestamp: new Date().toISOString(),
          actor: user?.name || 'System',
          action: 'user.created',
          entity_type: 'user',
          entity_id: id,
          entity_ref: newUser.username,
          new_state: { role: newUser.role, username: newUser.username },
        },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
    return createdUser;
  };

  const updateUser = async (id: string, updates: Partial<UserProfile>) => {
    /* Self-service (own profile/password, from Account) needs no admin right;
       changing anyone else - or granting yourself a role - does. */
    const isSelf = id === user?.id;
    const changesAuthority =
      updates.role !== undefined ||
      updates.isSuperAdmin !== undefined ||
      updates.is_active !== undefined;
    if ((!isSelf || changesAuthority) && !requireUserAdmin()) return;
    /* An admin password reset is a password SET, so it obeys the same rule as
       creating an account. It did not: the reset dialog only disabled its
       button on an empty string, so `updateUser(id, { password: 'a' })` was
       accepted and immediately hashed. */
    if (updates.password !== undefined) {
      const pwProblem = passwordProblem(updates.password);
      if (pwProblem) {
        showToast(pwProblem, 'error');
        return;
      }
    }
    // Revoke before the state update: a role / super-admin / password change
    // - or disabling the account - makes every existing token stale.
    if (
      updates.role !== undefined ||
      updates.isSuperAdmin !== undefined ||
      !!updates.password ||
      updates.is_active === false
    ) {
      revokeSessions(id);
    }
    setUsers((prev) =>
      prev.map((u) => (u.id === id ? { ...u, ...updates } : u)),
    );
    if (user && user.id === id) {
      setUser((prev) => (prev ? { ...prev, ...updates } : null));
    }

    // Persist to SQLite: profile edits AND password resets must survive a restart.
    if (!isDatabaseReady()) return;
    const persisted: Partial<UserRow> = {};
    if (updates.username !== undefined) persisted.username = updates.username;
    if (updates.email !== undefined) persisted.email = updates.email;
    if (updates.name !== undefined) persisted.name = updates.name;
    if (updates.role !== undefined) persisted.role = updates.role;
    if (updates.isSuperAdmin !== undefined) persisted.is_super_admin = updates.isSuperAdmin ? 1 : 0;
    if (updates.is_active !== undefined) persisted.is_active = updates.is_active ? 1 : 0;
    if (updates.password) {
      const hash = await hashPassword(updates.password);
      persisted.password_hash = hash;
      persisted.password_salt = hash.split('$')[2] ?? '';
    }
    if (Object.keys(persisted).length === 0) return;

    dbWrite(() => usersRepo.update(id, persisted));

    /* An admin reset is the recovery path for a forgotten password: rewrap
       the key under the new one, or the account signs in but can never open
       the database again. The resetting admin's in-memory key is the key. */
    if (updates.password) {
      const entryUsername = persisted.username ?? users.find((u) => u.id === id)?.username;
      if (entryUsername) await ensureUserKey(id, entryUsername, updates.password);
    }

    setUsers((prev) => prev.map((u) => (u.id === id ? { ...u, password: undefined } : u)));

    try {
      const isPasswordReset = !!updates.password;
      const action = isPasswordReset ? 'user.password_reset' : 'user.updated';
      const masked = { ...updates } as any;
      if (masked.password !== undefined) masked.password = '***';
      auditRepo.log({
        actor: user?.name || 'System',
        action,
        entity_type: 'user',
        entity_id: id,
        entity_ref: updates.username || (users.find((u) => u.id === id)?.username || id),
        new_state: masked,
        notes: updates.role ? `role -> ${updates.role}` : undefined,
      });
      setAuditEvents((prev) => [
        {
          id: nextAuditId(),
          timestamp: new Date().toISOString(),
          actor: user?.name || 'System',
          action,
          entity_type: 'user',
          entity_id: id,
          entity_ref: updates.username || (users.find((u) => u.id === id)?.username || id),
          new_state: masked,
        },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
  };

  const deleteUser = (id: string) => {
    if (!requireUserAdmin()) return;
    // The Super Admin account is protected; every other account can be removed.
    setUsers((prev) => prev.filter((u) => u.id !== id || !!u.isSuperAdmin));
    if (isDatabaseReady()) {
      const row = usersRepo.byId(id);
      if (row && !row.is_super_admin) {
        dbWrite(() => usersRepo.delete(id));
        try {
          auditRepo.log({
            actor: user?.name || 'System',
            action: 'user.deleted',
            entity_type: 'user',
            entity_id: id,
            entity_ref: row.username,
            old_state: { username: row.username, role: row.role },
          });
          setAuditEvents((prev) => [
            {
              id: nextAuditId(),
              timestamp: new Date().toISOString(),
              actor: user?.name || 'System',
              action: 'user.deleted',
              entity_type: 'user',
              entity_id: id,
              entity_ref: row.username,
              old_state: { username: row.username, role: row.role },
            },
            ...prev,
          ]);
        } catch { /* audit is best-effort */ }
      }
    }
  };

  const setUserPermissions = (userId: string, actions: string[]) => {
    if (!requireUserAdmin()) return;
    const normalized = Array.from(new Set((actions || []).filter(Boolean)));
    const target = users.find((u) => u.id === userId);
    const isSuper = !!target?.isSuperAdmin;
    const safe = isSuper ? normalized : normalized.filter((a) => !DESTRUCTIVE_ACTIONS.has(a));
    if (isDatabaseReady()) {
      try { dbWrite(() => userPermissionsRepo.setForUser(userId, safe, target?.isSuperAdmin ? [] : ALL_ACTIONS)); } catch { /* best-effort */ }
    }
    /* AUTH-03: the edited authority is exactly what a live token carries.
       Deleting the user's sessions (same rule as a role/password change) makes
       the next session check sign the old authority out instead of letting it
       run until expiry. */
    revokeSessions(userId);
    setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, permissions: safe } : u)));
    if (user?.id === userId) {
      setUser((prev) => (prev ? { ...prev, permissions: safe } : prev));
    }
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'user.permissions_changed',
        entity_type: 'user',
        entity_id: userId,
        entity_ref: (target?.username || userId),
        new_state: { permissions: safe },
      });
      setAuditEvents((prev) => [
        {
          id: nextAuditId(),
          timestamp: new Date().toISOString(),
          actor: user?.name || 'System',
          action: 'user.permissions_changed',
          entity_type: 'user',
          entity_id: userId,
          entity_ref: (target?.username || userId),
          new_state: { permissions: safe },
        },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
  };

  const setUserClinicScope = (userId: string, labIds: string[]) => {
    /* AUTH-03: the same admin boundary as every other account edit - the
       Settings tab was the only thing hiding this from non-admins. */
    if (!requireUserAdmin()) return;
    const normalized = (labIds || []).filter(Boolean);
    if (isDatabaseReady()) {
      try { dbWrite(() => userClinicsRepo.setForUser(userId, normalized)); } catch { /* best-effort */ }
    }
    // AUTH-03: clinic scope is authority too; old tokens must not keep the
    // previous scope alive.
    revokeSessions(userId);
    setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, clinic_ids: normalized } : u)));
    if (user?.id === userId) {
      setUser((prev) => (prev ? { ...prev, clinic_ids: normalized } : prev));
    }
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'user.clinic_scope_changed',
        entity_type: 'user',
        entity_id: userId,
        entity_ref: (users.find((u) => u.id === userId)?.username || userId),
        new_state: { clinic_ids: normalized },
      });
      setAuditEvents((prev) => [
        {
          id: nextAuditId(),
          timestamp: new Date().toISOString(),
          actor: user?.name || 'System',
          action: 'user.clinic_scope_changed',
          entity_type: 'user',
          entity_id: userId,
          entity_ref: (users.find((u) => u.id === userId)?.username || userId),
          new_state: { clinic_ids: normalized },
        },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
  };

  const changePassword = async (userId: string, currentPasswordAttempt: string, newPassword: string) => {
    const targetUser = users.find((u) => u.id === userId);
    if (!targetUser) {
      return { success: false, message: 'User account not found.' };
    }

    /* Self-service had no length rule at all — only "the two new fields match".
       Same hole as the admin reset, closed by the same shared rule. */
    const pwProblem = passwordProblem(newPassword);
    if (pwProblem) {
      return { success: false, message: pwProblem };
    }

    const hash = await hashPassword(newPassword);

    // Verify current password unless a Super Admin is performing the change
    if (isDatabaseReady() && !user?.isSuperAdmin) {
      const row = usersRepo.byId(userId);
      if (!row || !(await verifyPassword(currentPasswordAttempt || '', row.password_hash))) {
        return { success: false, message: 'Current password is incorrect.' };
      }
    }

    dbWrite(() => usersRepo.update(userId, { password_hash: hash, password_salt: hash.split('$')[2] ?? '' }));
    /* Keep the wrapper in step with the hash. Normally this rewraps the SAME
       key; a Super Admin may have changed the password without retyping the
       old one, and then the key in memory is rewrapped directly - a stale
       wrapper would lock the account out with no recovery. */
    const rewrapped = await rewrapAtRest(targetUser.username, currentPasswordAttempt || '', newPassword);
    if (!rewrapped && currentDek()) await ensureUserKey(userId, targetUser.username, newPassword);
    // A new password invalidates sessions minted with the old one (S5).
    revokeSessions(userId);
    setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, password: undefined } : u)));
    try {
      auditRepo.log({
        actor: user?.name || targetUser.name,
        action: 'user.password_changed',
        entity_type: 'user',
        entity_id: userId,
        entity_ref: targetUser.username,
      });
      setAuditEvents((prev) => [
        {
          id: nextAuditId(),
          timestamp: new Date().toISOString(),
          actor: user?.name || targetUser.name,
          action: 'user.password_changed',
          entity_type: 'user',
          entity_id: userId,
          entity_ref: targetUser.username,
        },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
    return { success: true, message: 'Password updated successfully!' };
  };

  // ────────────────────────────────────────────── backup / restore / wipe

  const getBackupData = () => {
    return {
      version: '2.0-sqlite-dump',
      export_date: new Date().toISOString(),
      database_name: 'dental_solutions_db',
      tables: { ...snapshot },
    };
  };

  const restoreBackupData = (data: any): boolean => {
    try {
      if (!data || typeof data !== 'object') return false;
      const tables = data.tables || data;
      if (Array.isArray(tables.cases)) setCases(tables.cases);
      if (Array.isArray(tables.labs)) setLabs(tables.labs);
      if (Array.isArray(tables.caseTypes)) setCaseTypes(tables.caseTypes);
      if (Array.isArray(tables.invoices)) setInvoices(tables.invoices);
      if (Array.isArray(tables.advancePayments)) setAdvancePayments(tables.advancePayments);
      if (Array.isArray(tables.accountAdjustments)) setAccountAdjustments(tables.accountAdjustments);
      if (Array.isArray(tables.journalEntries)) setJournalEntries(tables.journalEntries);
      if (Array.isArray(tables.auditEvents)) setAuditEvents(tables.auditEvents);
      if (Array.isArray(tables.reconciliationItems)) setReconciliationItems(tables.reconciliationItems);
      if (Array.isArray(tables.notifications)) setNotifications(tables.notifications);
      if (Array.isArray(tables.templates)) setTemplates(tables.templates);
      if (Array.isArray(tables.labContacts)) setLabContacts(tables.labContacts);
      if (Array.isArray(tables.labAddresses)) setLabAddresses(tables.labAddresses);
      if (Array.isArray(tables.pricingOverrides)) setPricingOverrides(tables.pricingOverrides);
      if (Array.isArray(tables.labReviews)) setLabReviews(tables.labReviews);
      if (Array.isArray(tables.doctorPreferences)) setDoctorPreferences(tables.doctorPreferences);
      if (tables.userPreferences) setUserPreferences(tables.userPreferences);
      if (tables.caseAttachments) setCaseAttachments(tables.caseAttachments);
      if (tables.caseNotes) setCaseNotes(tables.caseNotes);
      if (tables.brandingSettings) setBrandingSettings(tables.brandingSettings);
      if (Array.isArray(tables.savedVouchers)) setSavedVouchers(tables.savedVouchers);
      if (Array.isArray(tables.qcInspections)) setQcInspections(tables.qcInspections);
      if (Array.isArray(tables.users)) setUsers(tables.users.filter((u: any) => !u.is_hidden));
      return true;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('Failed to restore database backup:', err);
      return false;
    }
  };

  const wipeAllData = () => {
    // Config is restored below, before the sync effect rewrites `case_types`
    // from state — so it must NOT be blanked here.
    setCases([]);
    setLabs([]);
    setInvoices([]);
    setAdvancePayments([]);
    setAccountAdjustments([]);
    setJournalEntries([]);
    setAuditEvents([]);
    setReconciliationItems([]);
    setNotifications([]);
    setTemplates([]);
    setLabContacts([]);
    setLabAddresses([]);
    setPricingOverrides([]);
    setLabReviews([]);
    setDoctorPreferences([]);
    setUserPreferences(INITIAL_USER_PREFERENCES);
    setBrandingSettings(DEFAULT_BRANDING_SETTINGS);
    setSavedVouchers([]);
    setCaseAttachments({});
    setCaseNotes({});
    setQcInspections([]);

    // Purge the SQLite tables the collection sync does not own (D3) — the
    // tables it does own are emptied by the write-through rebuild that follows,
    // and branding / user preferences persist their defaults from the setters
    // above. User accounts are intentionally kept, so staff can still sign in.
    if (isDatabaseReady()) {
      dbWrite(() => {
        const db = getDatabase();
        for (const table of WIPE_EXPLICIT_TABLES) {
          try { db.run(`DELETE FROM ${table}`); } catch { /* table absent in this profile */ }
        }
        /* A factory reset means a clean slate: audit history is wiped too.
           (The voice/database merge keeps direct log rows across routine syncs;
           a reset is the one deliberate exception.) */
        try { auditRepo.clear(); } catch { /* no such table in this profile */ }
      });
    }

    // Clinic configuration survives the reset — and is reloaded HERE, not left
    // to a later mount, so the Catalog and Odontogram are usable the moment
    // the reset dialog closes instead of blank until the next app start.
    setCaseTypes(restoreConfigAfterReset());

    // Integrity self-check: a reset claims to leave a blank slate, so prove it.
    // Runs after the write-through rebuild (AppContext orders the sync effect
    // first), and raises a toast naming every failed check rather than letting
    // orphaned money rows survive in silence.
    refreshIntegrityReport();

    // Purge local storage safely
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        Object.keys(localStorage).forEach((key) => {
          /* The wrapped data keys survive a reset for the same reason user
             accounts do: without them the kept accounts could never open the
             encrypted database again. Everything else dsw_* goes. */
          if (key && key.startsWith('dsw_') && key !== 'dsw_auth_index') {
            safeRemoveItem(key);
          }
        });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('Notice clearing local storage:', e);
    }

    /* DATA-16: the pre-restore safety copy (IndexedDB/localStorage) and the
       desktop `.bak` files are full copies of the database that was just
       erased. Both are best-effort - the SQL purge above is authoritative. */
    void clearSafetySnapshot();
    purgeDesktopBackups();
  };

  /**
   * Clinic configuration that a system reset keeps: the service catalog and the
   * clinical specs. Both are configuration, not business data — deleting them
   * cost the operator a working price list until the next app start.
   *
   * The catalog is owned by the collection sync, so returning it into state
   * before that sync runs is what persists it. The clinical spec tables have no
   * React owner at all — `clinicalSpecsService` reads them straight out of
   * SQLite — so keeping them means not touching the rows, then broadcasting the
   * current set so an Odontogram or case editor open over the reset dialog
   * repaints immediately.
   */
  const restoreConfigAfterReset = (): CaseType[] => {
    let caseTypes: CaseType[] = [];
    if (isDatabaseReady()) {
      try {
        caseTypes = caseTypesRepo.all() as CaseType[];
      } catch (e: any) {
        // eslint-disable-next-line no-console
        console.error('[reset] could not reload the service catalog:', e?.message || e);
      }
    }
    // A database whose catalog was never seeded still gets the shipped
    // defaults — a reset must never hand back an unpriceable clinic.
    if (caseTypes.length === 0) caseTypes = INITIAL_CASE_TYPES;

    try {
      const specs = getClinicalSpecs(); // self-seeds the default rows if empty
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('clinical-specs-updated', { detail: specs }));
      }
    } catch {
      /* specs are non-critical: the Odontogram falls back to its own defaults */
    }

    return caseTypes;
  };

  return {
    createInitialAdmin,
    login,
    logout,
    addUser,
    updateUser,
    deleteUser,
    changePassword,
    setUserPermissions,
    setUserClinicScope,
    getBackupData,
    restoreBackupData,
    wipeAllData,
  };
}

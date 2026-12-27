import React, { createContext, useContext, useState, useEffect, useMemo, useRef, useCallback, useLayoutEffect } from 'react';
import { backoffStore } from './hooks/loginBackoff';
import { sha256Hex } from '../db/crypto';
import { lockAtRest } from '../db/atRestSession';
import { setBackupAuthorizationUser } from '../services/backupService';
import { canPost, can, deniedTooltip, ROLE_BASELINE, roleBaselineFor, setCustomRoleBaseline } from '../services/permissions';
import {
  DentalCase,
  DentalLab,
  CaseType,
  Invoice,
  AppNotification,
  CaseTemplate,
  LabContact,
  LabAddress,
  LabPricingOverride,
  LabReview,
  DoctorPreferredLab,
  UserPreferences,
  UserProfile,
  PaymentRecord,
  PaymentAttachment,
  LedgerEntry,
  LabFinancialSummary,
  CaseNote,
  CaseAttachment,
  BrandingSettings,
  SavedVoucher,
  AdvancePayment,
  AccountAdjustment,
  JournalEntry,
  AuditEvent,
  ReconciliationItem,
  QcInspection,
  QcCaseState,
  QcMetrics,
  QcCommand,
  QcReceipt,
  RoleDef
} from '../types';
import {
  buildInvoiceJournal,
  buildPaymentJournal,
  deriveInvoiceStatus,
  invoiceBalanceDue,
  invoiceJournalDescription,
  advanceRemaining,
  roundMoney,
} from '../services/financeDomain';
import { allocateAdvancesFifo } from '../services/transactionDomain';
import { invoicesCopiedFromCase } from '../services/invoiceCaseSync';
import {
  computeQcMetrics,
  deriveQcCaseState,
  nextCaseStatus,
  nextInspectionNo,
  qcDedupeKey,
  qcReasonLabel,
  statusAfterQc,
} from '../services/qcDomain';
import { businessDayFor, getTodayStr, getNowStamp } from '../utils/dateUtils';
import { useToday } from '../components/common/useToday';
import { stripDoctorHonorific } from '../utils/doctorName';
import { useSettingsDomain } from './hooks/useSettingsDomain';
import { useCasesDomain } from './hooks/useCasesDomain';
import { selectCasesToAutoArchive } from './hooks/autoArchive';
import {
  nextInvoiceNumber,
  nextPaymentNumber,
  nextAdjustmentNumber,
  planLegacyAdjustmentRenumbering,
  applyAdjustmentRenumberingToJournals,
  collectAllPayments,
  buildLabFinancialSummary,
  buildLedgerEntries,
} from '../services/ledgerDomain';
import { nextReservedInvoiceNumber } from '../services/invoiceNumbering';
import { attributedCreditTotal } from '../services/adjustmentAttribution';
import {
  planAdjustmentCreated,
  planAdjustmentUpdated,
  planAdjustmentDeleted,
} from '../services/adjustmentDomain';
import { buildLabDeletionImpact, applyLabDeletion } from '../services/labDeletion';
import type { LabDeletionImpact } from '../services/labDeletion';
import { applyBrandColor } from '../services/brandingTheme';
import { readNotificationCadence, readEscalationRule, NOTIFICATION_CONFIG_CHANGED } from '../services/notificationSettings';
import { loadWatchRules, watchRuleNotifications } from '../services/jarvisWatch';
import { clearOperatorMemory } from '../services/jarvisOperatorMemory';
import { useTransactionCommands } from './hooks/useTransactionCommands';
import type { PaymentPatch } from './hooks/useTransactionCommands';
import { useAuthDomain } from './hooks/useAuthDomain';
import { buildInvoiceAllocation } from '../services/paymentDomain';
import { sanitizeCaseUpdates } from '../services/caseValidation';
import { useBillingDomain } from './hooks/useBillingDomain';
import { useNotificationsDomain } from './hooks/useNotificationsDomain';
import { useVoucherLogging } from './hooks/useVoucherLogging';
import { reportsTabForView } from '../components/common/financeTabs';
import {
  buildStatusChangeNotification,
  buildQcFailedNotification,
  buildOverdueAlerts,
  buildUnpaidInvoiceAlerts,
  buildEscalationAlerts,
  buildAdjustmentNotification,
  prependUniqueNotifications,
  pruneResolvedAlerts,
} from '../services/notificationDomain';
import {
  collectDismissedFromNotifications,
  loadDismissedAlertIds,
  pruneResolvedDismissals,
  saveDismissedAlertIds,
  withoutDismissedAlerts,
} from '../services/notificationDismissals';
import { dbRows, dbMirror } from './hooks/domainState';
import { isDatabaseReady, getDatabase } from '../db/core';
import {
  attachmentRowsToMirrorMeta,
  attachmentSealDek,
  externalizeAttachments,
  parseDataUrl,
  pruneOrphanAttachmentBlobs,
  putAttachmentBlob,
} from '../db/attachmentStore';
import { DEFAULT_BRANDING_SETTINGS } from '../db/defaults';
import { syncCollectionsToDb, primeSyncedCollections, markCollectionsSynced, AUDIT_MIRROR_CAP } from '../db/syncCore';
import { peekPendingSignIn, takePendingSignIn } from '../services/pendingSignIn';
import { runIntegrityCheckSafe, IntegrityReport } from '../db/integrityCheck';
import {
  usersRepo, casesRepo, caseTemplatesRepo,
  sessionsRepo, labContactsRepo, labAddressesRepo, labPricingOverridesRepo, labReviewsRepo,
  doctorPreferredLabsRepo, qcInspectionsRepo, userClinicsRepo, userPermissionsRepo, rolesRepo, auditRepo,
  attachmentsRepo,
} from '../db/repos';
import type { UserRow } from '../db/repos';


/**
 * Authority for a privileged command.
 *
 * A missing user used to SKIP the permission check (`user && !can(...)`), so a
 * background job, restore path or future automation running while signed out
 * inherited full authority. Privileged commands (delete / void / refund /
 * month close / user or permission edits / restore / wipe) now need an
 * accountable actor: a signed-in user the matrix allows, or an EXPLICIT
 * `{ system: true }` from an internal caller. Silence is a denial.
 */
export interface SystemAuthority {
  system: true;
}

/** True only when the caller has explicitly declared an internal system call. */
const isSystemCall = (authority?: SystemAuthority): boolean => authority?.system === true;

/** Privileged-action policy for module actions (see SystemAuthority). */
function hasAuthority(user: UserProfile | null, action: string, authority?: SystemAuthority): boolean {
  if (isSystemCall(authority)) return true;
  return !!user && can(user, action);
}

/** Privileged-action policy for billing posts (see SystemAuthority). */
function hasPostAuthority(user: UserProfile | null, action: string, authority?: SystemAuthority): boolean {
  if (isSystemCall(authority)) return true;
  return !!user && canPost(user, action);
}

// ─────────────────────────────────────────────────────────────
// SQLite sync: hydration, DB writes, mirror cache, diagnostics
// ─────────────────────────────────────────────────────────────

// Shared hydration helpers (mirror, dbRows, groupers) live in ./hooks/domainState
// so every domain hook and this context share ONE dbMirror instance.
export const DEFAULT_BRANDING = DEFAULT_BRANDING_SETTINGS;

/**
 * Exactly what a clinic delete would take with it. Defined in
 * `services/labDeletion` next to the cascade that computes it, so the dialog and
 * the deletion cannot disagree about what is being destroyed.
 */
export type { LabDeletionImpact } from '../services/labDeletion';

interface AppContextType {
  // Navigation & User
  currentView: string;
  setCurrentView: (view: string) => void;
  user: UserProfile | null;
  /** True while the locked screen's credentials are being signed in. */
  signingIn: boolean;
  users: UserProfile[];
  login: (usernameOrEmail: string, passwordAttempt: string, rememberMe?: boolean) => Promise<boolean>;
  logout: () => void;
  /**
   * Accounts that cannot open the newly encrypted database until an
   * administrator resets their password. Non-null right after the one-time
   * migration; the dialog it drives must be acknowledged, not dismissed.
   */
  atRestMigration: { accounts: { id: string; name: string; username: string }[] } | null;
  acknowledgeAtRestMigration: () => void;
  todayStr: string;
  addUser: (newUser: Omit<UserProfile, 'id' | 'created_at'>) => Promise<UserProfile | undefined>;
  updateUser: (id: string, updates: Partial<UserProfile>) => void;
  deleteUser: (id: string) => void;
  changePassword: (userId: string, currentPasswordAttempt: string, newPassword: string) => Promise<{ success: boolean; message: string }>;
  setUserClinicScope: (userId: string, labIds: string[]) => void;
  setUserPermissions: (userId: string, actions: string[]) => void;
  // RBAC v4: custom roles. addRole returns the created row (undefined if the
  // name is blank or taken); deleteRole returns false when the role is a
  // built-in or is still referenced by users.
  roles: RoleDef[];
  addRole: (name: string, description: string, permissions: string[]) => RoleDef | undefined;
  updateRole: (id: string, patch: { name?: string; description?: string; permissions?: string[] }) => void;
  deleteRole: (id: string) => boolean;
  createInitialAdmin: (name: string, username: string, password: string) => Promise<void>;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;

  // Data collections
  cases: DentalCase[];
  labs: DentalLab[];
  caseTypes: CaseType[];
  invoices: Invoice[];
  notifications: AppNotification[];
  templates: CaseTemplate[];
  labContacts: LabContact[];
  labAddresses: LabAddress[];
  pricingOverrides: LabPricingOverride[];
  labReviews: LabReview[];
  doctorPreferences: DoctorPreferredLab[];
  userPreferences: UserPreferences;
  /** Boot-time DB integrity self-check result (null until the boot sweep ran). */
  integrityReport: IntegrityReport | null;
  runIntegritySelfCheck: () => void;
  caseAttachments: Record<string, CaseAttachment[]>;
  /* Quality control — append-only stream, one command, derived reads. */
  qcInspections: QcInspection[];
  recordQcCase: (command: QcCommand) => QcReceipt;
  getQcState: (caseId: string) => QcCaseState;
  getQcMetrics: () => QcMetrics;
  caseNotes: Record<string, CaseNote[]>;
  brandingSettings: BrandingSettings;
  savedVouchers: SavedVoucher[];
  advancePayments: AdvancePayment[];
  accountAdjustments: AccountAdjustment[];
  journalEntries: JournalEntry[];
  auditEvents: AuditEvent[];
  reconciliationItems: ReconciliationItem[];
  /** Mark a bank/cheque payment as reconciled against the bank statement. */
  reconcileItemV2: (id: string, matchNotes?: string) => void;
  /** Raise a reconciliation exception (unmatched amount, wrong reference…). */
  flagReconciliationExceptionV2: (id: string, reason: string) => void;

  // Computed metrics
  unreadCount: number;
  overdueCount: number;

  // Actions
  // Branding
  updateBrandingSettings: (updates: Partial<BrandingSettings>) => void;

  // Backup & Restore
  getBackupData: () => any;
  wipeAllData: () => void;

  // Cases
  addCase: (caseData: Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>) => DentalCase;
  updateCase: (id: string, updates: Partial<DentalCase>, note?: string) => void;
  deleteCase: (id: string, authority?: SystemAuthority) => void;
  /** Move a delivered/completed case out of the active workstation into the archive. */
  archiveCase: (id: string) => void;
  /** Bring an archived case back to the active workstation. */
  restoreCase: (id: string) => void;
  /** Permanently remove an archived case (typed-confirmation guard lives in the UI). */
  deleteCasePermanently: (id: string) => void;
  addCaseNote: (caseId: string, noteText: string, author: string) => void;
  editCaseNote: (caseId: string, noteId: string, noteText: string) => void;
  deleteCaseNote: (caseId: string, noteId: string) => void;
  addCaseAttachment: (caseId: string, file: Omit<CaseAttachment, 'id' | 'case_id' | 'uploaded_at'>) => void;
  deleteCaseAttachment: (caseId: string, attachmentId: string) => void;

  // Templates
  saveAsTemplate: (templateName: string, caseData: DentalCase, description?: string) => void;
  deleteTemplate: (templateId: string) => void;

  // Labs
  addLab: (lab: Omit<DentalLab, 'id' | 'created_at' | 'rating' | 'reviews_count' | 'opening_balance' | 'opening_balance_type'> & { opening_balance?: number; opening_balance_type?: 'debit' | 'credit' }) => DentalLab;
  updateLab: (id: string, updates: Partial<DentalLab>) => void;
  deleteLab: (id: string, authority?: SystemAuthority) => void;
  /**
   * What a clinic delete would destroy, computed without performing it.
   *
   * The delete is a hard, unrecoverable cascade, so the confirmation dialog has
   * to be able to say exactly what is about to go — counts AND money totals —
   * before the operator types DELETE. Reading the same collections the cascade
   * will read is what keeps the warning honest: one source, so the list cannot
   * drift from what actually happens.
   */
  labDeletionImpact: (id: string) => LabDeletionImpact;
  reassignLabRecords: (fromLabId: string, toLabId: string) => boolean;
  addLabContact: (contact: Omit<LabContact, 'id'>) => void;
  deleteLabContact: (id: string) => void;
  addLabAddress: (address: Omit<LabAddress, 'id'>) => void;
  deleteLabAddress: (id: string) => void;
  addPricingOverride: (override: Omit<LabPricingOverride, 'id'>) => void;
  deletePricingOverride: (id: string, authority?: SystemAuthority) => void;

  // Doctor Preferences
  setDoctorPreferredLab: (doctorName: string, labId: string, labName: string) => void;
  getDoctorPreferredLab: (doctorName: string) => DoctorPreferredLab | undefined;

  // Case Types
  addCaseType: (ct: Omit<CaseType, 'id' | 'created_at'>) => void;
  updateCaseType: (id: string, updates: Partial<CaseType>) => void;
  deleteCaseType: (id: string, authority?: SystemAuthority) => void;

  // Invoices & Billing
  allPayments: PaymentRecord[];
  getLabFinancialSummary: (labId: string) => LabFinancialSummary;
  getLedgerEntries: (filterLabId?: string) => LedgerEntry[];
  bulkMarkPaid: (invoiceIds: string[], paymentDate?: string, authority?: SystemAuthority) => void;
  deleteInvoice: (id: string, authority?: SystemAuthority) => void;

  // Advance Payments & Account Adjustments
  recordAccountAdjustment: (
    labId: string,
    type: 'credit_note' | 'debit_adjustment' | 'refund',
    amount: number,
    reason: string,
    referenceNumber?: string,
    attachments?: PaymentAttachment[],
    date?: string
  ) => AccountAdjustment;
  deleteAccountAdjustment: (id: string) => boolean;
  updateAccountAdjustment: (
    id: string,
    patch: {
      amount?: number;
      reason?: string;
      date?: string;
      reference_number?: string;
    }
  ) => boolean;
  /**
   * Renumber legacy-shaped adjustment vouchers (`CR-0001`) to continue the
   * year format already in use (`CR-2026-0008`). Returns how many changed.
   * Never touches a voucher that already carries a year-formatted number.
   */
  renumberLegacyAdjustmentNumbers: () => number;

  // Payments & Receivables 2.0 Core Financial Engine
  recordTransactionV2: (command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque' | 'advance';
    date: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    allocations: { invoiceId: string; amount: number }[];
    saveRemainingAsAdvance?: boolean;
    isVerified?: boolean;
  }) => { payment: PaymentRecord; receiptNumber: string; journal: JournalEntry };
  recordAdvanceDepositV2: (command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque';
    date?: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    isVerified?: boolean;
  }) => { advance: AdvancePayment; receiptNumber: string; journal: JournalEntry };
  applyAdvanceCreditV2: (command: {
    clinicId: string;
    invoiceId: string;
    amount: number;
    notes?: string;
  }) => boolean;
  /**
   * Tie an existing clinic-level credit note to one invoice. A 0/0 memo in the
   * ledger: the note already posted its credit when it was issued.
   */
  applyCreditNoteToInvoiceV2: (command: {
    clinicId: string;
    adjustmentId: string;
    invoiceId: string;
    amount: number;
  }) => boolean;
  /** Correct an advance deposit's business date / reference / note. */
  updateAdvancePaymentV2: (
    id: string,
    patch: { payment_date?: string; reference_number?: string; notes?: string }
  ) => boolean;
  issueCreditNoteV2: (command: {
    clinicId: string;
    invoiceId: string;
    amount: number;
    reasonCode: string;
    reasonText: string;
    approvedBy?: string;
    /** Kept in step with the hook's own signature — the form was collecting
     *  these and the context type here is what made them un-passable. */
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    date?: string;
  }) => AccountAdjustment;
  /** Delete a payment entry (its whole receipt); invoices are never touched. */
  deletePaymentV2: (paymentId: string) => boolean;
  /** Change a payment entry's amount; refused when it would overpay the invoice. */
  updatePaymentAmountV2: (paymentId: string, amount: number) => boolean;
  updatePaymentV2: (paymentId: string, patch: PaymentPatch) => boolean;

  // Saved Vouchers & Slips
  saveVoucherToSystem: (voucher: Omit<SavedVoucher, 'id' | 'created_at' | 'saved_by'>) => SavedVoucher;
  deleteSavedVoucher: (id: string) => void;

  // Notifications
  markNotificationRead: (id: string) => void;
  markNotificationUnread: (id: string) => void;
  markAllNotificationsRead: () => void;
  clearReadNotifications: () => void;
  clearAllNotifications: () => void;
  archiveNotification: (id: string) => void;
  restoreNotification: (id: string) => void;
  deleteNotification: (id: string) => void;
  addNotification: (notification: Omit<AppNotification, 'id' | 'created_at'>) => void;

  // Selected Case Modal helper
  selectedCaseForModal: DentalCase | null;
  setSelectedCaseForModal: (c: DentalCase | null) => void;

  // Global In-App Toast
  toast: { id: string; message: string; type: 'success' | 'error' | 'info' | 'warning' } | null;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  hideToast: () => void;

  // NOTE: a context-driven global confirmation modal used to live here
  // (confirmModal / closeConfirmModal). It was PERMANENTLY INERT: the only
  // writer of that state was closeConfirmModal itself, which sets it to null,
  // so no call site could ever open one and the component always rendered
  // null. Two confirm dialogs shipped for the same job — this dead one and
  // `common/ui/ConfirmDialog`, which 16 call sites actually use. The working
  // one is kept; this slice and its component are gone.

  // Settings
  updateUserPreferences: (prefs: Partial<UserPreferences>) => void;
  
  // Quick Search
  searchTerm: string;
  setSearchTerm: (term: string) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

/* ─── Context slices ──────────────────────────────────────────────────────────
 *
 * One provider used to publish ONE value object holding every collection and
 * ~90 handlers. Memoizing that object helped only until any single field moved:
 * a toast, a search keystroke or a case edit handed every consumer a brand-new
 * object, so the whole shell re-rendered. The value is now published as five
 * independent slices, each with its own memo, so a consumer subscribes to the
 * part it reads:
 *
 *   auth    - signed-in user, users, roles, at-rest migration notice
 *   data    - scoped collections, derived metrics and read-only selectors
 *   actions - command functions (kept stable, see useStableCommands)
 *   ui      - current view, sidebar, search text, selected case
 *   toast   - the transient toast
 *
 * `useApp()` still returns the whole surface and still re-renders on anything
 * (compatibility); new consumers should use the slice hooks. Granularity is per
 * context: a component reading only `useAppToast()` does not re-render when a
 * case changes, while a `useApp()` consumer still re-renders on any slice.
 */

type AppAuthSlice = Pick<
  AppContextType,
  | 'user' | 'signingIn' | 'users' | 'atRestMigration' | 'acknowledgeAtRestMigration' | 'roles'
>;

type AppDataSlice = Pick<
  AppContextType,
  | 'cases' | 'labs' | 'caseTypes' | 'invoices' | 'notifications' | 'templates'
  | 'labContacts' | 'labAddresses' | 'pricingOverrides' | 'labReviews' | 'doctorPreferences'
  | 'userPreferences' | 'integrityReport' | 'caseAttachments' | 'qcInspections'
  | 'getQcState' | 'getQcMetrics' | 'caseNotes' | 'brandingSettings' | 'savedVouchers'
  | 'advancePayments' | 'accountAdjustments' | 'journalEntries' | 'auditEvents'
  | 'reconciliationItems' | 'unreadCount' | 'overdueCount' | 'allPayments'
  | 'getLabFinancialSummary' | 'getLedgerEntries' | 'getDoctorPreferredLab'
  | 'labDeletionImpact' | 'todayStr'
>;

type AppActionsSlice = Pick<
  AppContextType,
  | 'login' | 'logout' | 'addUser' | 'updateUser' | 'deleteUser' | 'changePassword'
  | 'setUserClinicScope' | 'setUserPermissions' | 'addRole' | 'updateRole' | 'deleteRole'
  | 'createInitialAdmin' | 'runIntegritySelfCheck' | 'recordQcCase'
  | 'reconcileItemV2' | 'flagReconciliationExceptionV2' | 'updateBrandingSettings'
  | 'getBackupData' | 'wipeAllData' | 'addCase' | 'updateCase' | 'deleteCase'
  | 'archiveCase' | 'restoreCase' | 'deleteCasePermanently' | 'addCaseNote' | 'editCaseNote'
  | 'deleteCaseNote' | 'addCaseAttachment' | 'deleteCaseAttachment' | 'saveAsTemplate'
  | 'deleteTemplate' | 'addLab' | 'updateLab' | 'deleteLab' | 'reassignLabRecords'
  | 'addLabContact' | 'deleteLabContact' | 'addLabAddress' | 'deleteLabAddress'
  | 'addPricingOverride' | 'deletePricingOverride' | 'setDoctorPreferredLab'
  | 'addCaseType' | 'updateCaseType' | 'deleteCaseType' | 'bulkMarkPaid' | 'deleteInvoice'
  | 'recordAccountAdjustment' | 'deleteAccountAdjustment' | 'updateAccountAdjustment'
  | 'renumberLegacyAdjustmentNumbers' | 'recordTransactionV2' | 'recordAdvanceDepositV2'
  | 'applyAdvanceCreditV2' | 'applyCreditNoteToInvoiceV2' | 'updateAdvancePaymentV2'
  | 'issueCreditNoteV2' | 'deletePaymentV2' | 'updatePaymentAmountV2' | 'updatePaymentV2'
  | 'saveVoucherToSystem' | 'deleteSavedVoucher' | 'markNotificationRead'
  | 'markNotificationUnread' | 'markAllNotificationsRead' | 'clearReadNotifications'
  | 'clearAllNotifications' | 'archiveNotification' | 'restoreNotification'
  | 'deleteNotification' | 'addNotification' | 'updateUserPreferences'
>;

type AppUiSlice = Pick<
  AppContextType,
  | 'currentView' | 'setCurrentView' | 'sidebarOpen' | 'setSidebarOpen' | 'selectedCaseForModal' | 'setSelectedCaseForModal'
>;

type AppSearchSlice = Pick<AppContextType, 'searchTerm' | 'setSearchTerm'>;

type AppToastSlice = Pick<AppContextType, 'toast' | 'showToast' | 'hideToast'>;

/**
 * A narrow slice for surfaces that only need the operator's preferences —
 * most importantly the voice gate. Subscribing to the full data slice to read
 * `voice_enabled` made every case edit re-render the voice stack even when
 * voice was switched off.
 */
type AppSettingsSlice = Pick<AppContextType, 'userPreferences' | 'brandingSettings' | 'updateUserPreferences'>;

/**
 * Phase 4 domain slices. The single data slice moved whenever ANY collection
 * changed, so a case edit re-rendered billing, lab and notification consumers.
 * Each domain is memoized on only its own fields; `clinicScope` preserves the
 * array identity of untouched collections, so unrelated domains stay stable.
 */
type AppCasesSlice = Pick<
  AppContextType,
  | 'cases' | 'caseNotes' | 'caseAttachments' | 'qcInspections'
  | 'getQcState' | 'getQcMetrics' | 'overdueCount' | 'templates' | 'todayStr'
>;

type AppBillingSlice = Pick<
  AppContextType,
  | 'invoices' | 'allPayments' | 'advancePayments' | 'accountAdjustments'
  | 'journalEntries' | 'savedVouchers' | 'reconciliationItems'
  | 'getLabFinancialSummary' | 'getLedgerEntries'
>;

type AppLabsSlice = Pick<
  AppContextType,
  | 'labs' | 'labContacts' | 'labAddresses' | 'pricingOverrides' | 'labReviews'
  | 'doctorPreferences' | 'caseTypes' | 'getDoctorPreferredLab'
>;

/** Cross-collection cascade selector used only by the delete-clinic dialog. */
type AppCascadeSlice = Pick<AppContextType, 'labDeletionImpact'>;

type AppNotificationsSlice = Pick<AppContextType, 'notifications' | 'unreadCount'>;

type AppAuditSlice = Pick<AppContextType, 'auditEvents' | 'integrityReport'>;

const AppAuthContext = createContext<AppAuthSlice | undefined>(undefined);
const AppDataContext = createContext<AppDataSlice | undefined>(undefined);
const AppCasesContext = createContext<AppCasesSlice | undefined>(undefined);
const AppBillingContext = createContext<AppBillingSlice | undefined>(undefined);
const AppLabsContext = createContext<AppLabsSlice | undefined>(undefined);
const AppNotificationsContext = createContext<AppNotificationsSlice | undefined>(undefined);
const AppAuditContext = createContext<AppAuditSlice | undefined>(undefined);
const AppCascadeContext = createContext<AppCascadeSlice | undefined>(undefined);
const AppActionsContext = createContext<AppActionsSlice | undefined>(undefined);
const AppUiContext = createContext<AppUiSlice | undefined>(undefined);
const AppSearchContext = createContext<AppSearchSlice | undefined>(undefined);
const AppToastContext = createContext<AppToastSlice | undefined>(undefined);
const AppSettingsContext = createContext<AppSettingsSlice | undefined>(undefined);

const sliceHook = <T,>(ctx: React.Context<T | undefined>, name: string) => (): T => {
  const value = useContext(ctx);
  if (value === undefined) throw new Error(`${name} must be used within an AppProvider`);
  return value;
};

/** Subscribe to the collections/metrics/selectors slice only. */

export const useAppData = sliceHook(AppDataContext, 'useAppData');
/** Subscribe to the signed-in user, users and roles slice only. */
export const useAppAuth = sliceHook(AppAuthContext, 'useAppAuth');
/** Subscribe to the command functions slice only (its identity is stable). */
export const useAppActions = sliceHook(AppActionsContext, 'useAppActions');
/** Subscribe to navigation/sidebar/selected-case state only. */
export const useAppUi = sliceHook(AppUiContext, 'useAppUi');
/** Subscribe to the quick-search term only - isolated so typing does not
     ripple to the sidebar, rail or any other shell consumer. */
export const useAppSearch = sliceHook(AppSearchContext, 'useAppSearch');
/** Subscribe to the transient toast only. */
export const useAppToast = sliceHook(AppToastContext, 'useAppToast');
/** Subscribe to operator preferences/branding only (no data collections). */
export const useAppSettings = sliceHook(AppSettingsContext, 'useAppSettings');
/** Subscribe to cases, notes, attachments and QC only. */
export const useAppCases = sliceHook(AppCasesContext, 'useAppCases');
/** Subscribe to invoices, payments, journals and ledger selectors only. */
export const useAppBilling = sliceHook(AppBillingContext, 'useAppBilling');
/** Subscribe to clinics, catalog and lab contacts only. */
export const useAppLabs = sliceHook(AppLabsContext, 'useAppLabs');
/** Subscribe to notifications and unread count only. */
export const useAppNotifications = sliceHook(AppNotificationsContext, 'useAppNotifications');
/** Subscribe to audit events and integrity report only. */
export const useAppAudit = sliceHook(AppAuditContext, 'useAppAudit');
/** Subscribe to the cross-collection delete-clinic impact selector only. */
export const useAppCascade = sliceHook(AppCascadeContext, 'useAppCascade');

type AnyCommand = (...args: any[]) => any;

/**
 * A facade over command functions whose identities are kept stable for the
 * lifetime of the provider.
 *
 * Every domain hook (`useAuthDomain`, `useTransactionCommands`, …) returns
 * fresh closures on each render. A context carrying them changes identity on
 * every render, which re-renders every consumer even when nothing they read
 * changed. Each facade function forwards to the LATEST COMMITTED implementation
 * (the ref is written in a layout effect, never during render), so it can never
 * run code from an uncommitted tree.
 *
 * Only commands belong here. Selectors (getQcState, getLedgerEntries, …) run
 * during render and must read the current render's state, so they stay real
 * closures in the data slice.
 */
function useStableCommands<T extends Record<string, AnyCommand>>(live: T): T {
  const liveRef = useRef(live);
  useLayoutEffect(() => {
    liveRef.current = live;
  });
  const facadeRef = useRef<T | null>(null);
  if (!facadeRef.current) {
    const facade: Record<string, AnyCommand> = {};
    for (const key of Object.keys(live)) {
      facade[key] = (...args: unknown[]) => liveRef.current[key](...args);
    }
    facadeRef.current = facade as T;
  }
  return facadeRef.current;
}

/**
 * Hex token from the platform CSPRNG. The Math.random fallback only ever runs on
 * a runtime that exposes no WebCrypto at all (neither is acceptable for tokens,
 * but a missing crypto object must not crash the boot path).
 */
function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  try {
    crypto.getRandomValues(buf);
  } catch {
    for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The session token lives in sessionStorage: a session belongs to this tab,
 * and a reload starts locked anyway (the data key is memory-only, so nothing
 * could be read without a password even if a token came back).
 *
 * Reads check both stores so a token written by an older build is found and
 * cleared instead of lingering; a write always clears the other store so one
 * token never exists twice.
 */
const SESSION_TOKEN_KEY = 'dsw_session_token';

function readSessionToken(): string | null {
  try {
    for (const store of [localStorage, sessionStorage]) {
      const raw = store.getItem(SESSION_TOKEN_KEY);
      if (!raw || raw === 'undefined' || raw === 'null') continue;
      return JSON.parse(raw) as string;
    }
  } catch { /* storage unavailable */ }
  return null;
}

function writeSessionToken(token: string): void {
  try {
    localStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.setItem(SESSION_TOKEN_KEY, JSON.stringify(token));
  } catch { /* storage unavailable - the session still works in memory */ }
}

function clearSessionToken(): void {
  try {
    localStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
  } catch { /* storage unavailable */ }
}

/**
 * What the `sessions` table stores: the hash, never the raw token. The raw
 * value stays in the browser's storage, so a copied database or backup holds
 * nothing that can be replayed as a sign-in.
 */
const hashSessionToken = (raw: string): Promise<string> => sha256Hex(raw);

// ─────────────────────────────────────────────────────────────
// Clinic scope (RBAC v2): one pure view per clinic-owned collection
// ─────────────────────────────────────────────────────────────

/**
 * The clinics a user may see, or null when they are unrestricted. A user with
 * no assignment rows keeps the historical "sees everything" behaviour; only an
 * explicit assignment narrows the view.
 */
export function allowedLabIdsFor(
  user: Pick<UserProfile, 'isSuperAdmin' | 'clinic_ids'> | null,
): Set<string> | null {
  if (!user || user.isSuperAdmin) return null;
  const ids = user.clinic_ids || [];
  return ids.length ? new Set(ids) : null;
}

/**
 * Filter a clinic-owned collection. `null` means unrestricted and returns the
 * collection untouched. Rows that cannot be attributed to a clinic are hidden
 * by default - for PHI that is the safe direction - unless `keepUnassigned`
 * says otherwise (legacy invoices predate clinic ids and must stay visible).
 */
export function scopeToClinics<T>(
  items: T[],
  allowedLabIds: Set<string> | null,
  labIdOf: (item: T) => string | null | undefined,
  options: { keepUnassigned?: boolean } = {},
): T[] {
  if (!allowedLabIds) return items;
  return items.filter((item) => {
    const labId = labIdOf(item);
    if (!labId) return options.keepUnassigned === true;
    return allowedLabIds.has(labId);
  });
}

/** Keep only map entries (notes, attachments) whose owning case is in scope. */
function scopeCaseMap<T>(
  map: Record<string, T[]>,
  allowedLabIds: Set<string> | null,
  caseLabById: Map<string, string>,
): Record<string, T[]> {
  if (!allowedLabIds) return map;
  const next: Record<string, T[]> = {};
  for (const [caseId, items] of Object.entries(map)) {
    const labId = caseLabById.get(caseId);
    if (labId && allowedLabIds.has(labId)) next[caseId] = items;
  }
  return next;
}

export interface ClinicScopeInput {
  allowedLabIds: Set<string> | null;
  labs: DentalLab[];
  invoices: Invoice[];
  advancePayments: AdvancePayment[];
  accountAdjustments: AccountAdjustment[];
  cases: DentalCase[];
  caseNotes: Record<string, CaseNote[]>;
  caseAttachments: Record<string, CaseAttachment[]>;
  qcInspections: QcInspection[];
  savedVouchers: SavedVoucher[];
  journalEntries: JournalEntry[];
  auditEvents: AuditEvent[];
  reconciliationItems: ReconciliationItem[];
}

export interface ClinicScopeResult {
  labs: DentalLab[];
  invoices: Invoice[];
  advancePayments: AdvancePayment[];
  accountAdjustments: AccountAdjustment[];
  cases: DentalCase[];
  allPayments: PaymentRecord[];
  caseNotes: Record<string, CaseNote[]>;
  caseAttachments: Record<string, CaseAttachment[]>;
  qcInspections: QcInspection[];
  savedVouchers: SavedVoucher[];
  journalEntries: JournalEntry[];
  auditEvents: AuditEvent[];
  reconciliationItems: ReconciliationItem[];
}

/**
 * Every clinic-owned collection the context publishes, narrowed in one place.
 * Collections that hang off a case (notes, attachments, QC, vouchers) follow
 * their case's clinic; payments are derived from the scoped invoices so a
 * payment can never outlive the invoice that owns it; audit events follow the
 * clinic of the entity they describe and are hidden when they describe none.
 */
export function buildClinicScope(input: ClinicScopeInput): ClinicScopeResult {
  const { allowedLabIds } = input;

  const labs = scopeToClinics(input.labs, allowedLabIds, (l) => l.id);
  const invoices = scopeToClinics(input.invoices, allowedLabIds, (i) => i.lab_id, { keepUnassigned: true });
  const advancePayments = scopeToClinics(input.advancePayments, allowedLabIds, (a) => a.lab_id, { keepUnassigned: true });
  const accountAdjustments = scopeToClinics(input.accountAdjustments, allowedLabIds, (a) => a.lab_id, { keepUnassigned: true });
  const cases = scopeToClinics(input.cases, allowedLabIds, (c) => c.lab_id);

  // Derived from the scoped invoices, never from the raw payment list.
  const allPayments = collectAllPayments(invoices);

  const caseLabById = new Map(input.cases.map((c) => [c.id, c.lab_id]));
  const caseNotes = scopeCaseMap(input.caseNotes, allowedLabIds, caseLabById);
  const caseAttachments = scopeCaseMap(input.caseAttachments, allowedLabIds, caseLabById);
  const qcInspections = scopeToClinics(input.qcInspections, allowedLabIds, (q) => caseLabById.get(q.case_id));
  const savedVouchers = scopeToClinics(input.savedVouchers, allowedLabIds, (v) => caseLabById.get(v.case_id));
  const journalEntries = scopeToClinics(input.journalEntries, allowedLabIds, (j) => j.lab_id);
  const reconciliationItems = scopeToClinics(input.reconciliationItems, allowedLabIds, (r) => r.lab_id);

  let auditEvents = input.auditEvents;
  if (allowedLabIds) {
    const invoiceLabById = new Map(input.invoices.map((i) => [i.id, i.lab_id]));
    const paymentLabById = new Map(collectAllPayments(input.invoices).map((p) => [p.id, p.lab_id]));
    const advanceLabById = new Map(input.advancePayments.map((a) => [a.id, a.lab_id]));
    const adjustmentLabById = new Map(input.accountAdjustments.map((a) => [a.id, a.lab_id]));
    const reconciliationLabById = new Map(input.reconciliationItems.map((r) => [r.id, r.lab_id]));

    const labOfEvent = (event: AuditEvent): string | undefined => {
      switch ((event.entity_type || '').toLowerCase()) {
        case 'case': return caseLabById.get(event.entity_id);
        case 'invoice': return invoiceLabById.get(event.entity_id);
        case 'payment': return paymentLabById.get(event.entity_id);
        case 'advance_payment': return advanceLabById.get(event.entity_id);
        case 'adjustment':
        case 'account_adjustment': return adjustmentLabById.get(event.entity_id);
        case 'reconciliation': return reconciliationLabById.get(event.entity_id);
        // A clinic's own audit rows carry the clinic id as their entity id.
        case 'dentallab':
        case 'lab':
        case 'clinic': return event.entity_id;
        // role/user/settings/permission events belong to no clinic: a scoped
        // user does not get the global administration trail.
        default: return undefined;
      }
    };

    auditEvents = input.auditEvents.filter((event) => {
      const labId = labOfEvent(event);
      return !!labId && allowedLabIds.has(labId);
    });
  }

  return {
    labs,
    invoices,
    advancePayments,
    accountAdjustments,
    cases,
    allPayments,
    caseNotes,
    caseAttachments,
    qcInspections,
    savedVouchers,
    journalEntries,
    auditEvents,
    reconciliationItems,
  };
}

/**
 * Structural sharing for the scoped view.
 *
 * `buildClinicScope` re-filters every collection whenever ONE input changes, so
 * a case edit handed consumers brand-new invoice, lab, payment and journal
 * arrays. Every downstream `useMemo` keyed on those arrays re-ran for content
 * that had not changed. Reuse the previous array whenever the items are the
 * same objects in the same order.
 */
function sameItems<T>(before: T[], after: T[]): boolean {
  if (before.length !== after.length) return false;
  for (let i = 0; i < after.length; i += 1) if (before[i] !== after[i]) return false;
  return true;
}

function reuseArray<T>(before: T[] | undefined, after: T[]): T[] {
  return before && sameItems(before, after) ? before : after;
}

function reuseRecord<T>(before: Record<string, T[]> | undefined, after: Record<string, T[]>): Record<string, T[]> {
  if (!before) return after;
  const beforeKeys = Object.keys(before);
  const afterKeys = Object.keys(after);
  if (beforeKeys.length !== afterKeys.length) return after;
  for (const key of afterKeys) {
    const previous = before[key];
    if (!previous || (previous !== after[key] && !sameItems(previous, after[key]))) return after;
  }
  return before;
}

function stabilizeClinicScope(previous: ClinicScopeResult | null, next: ClinicScopeResult): ClinicScopeResult {
  if (!previous) return next;
  const stable: ClinicScopeResult = {
    labs: reuseArray(previous.labs, next.labs),
    invoices: reuseArray(previous.invoices, next.invoices),
    advancePayments: reuseArray(previous.advancePayments, next.advancePayments),
    accountAdjustments: reuseArray(previous.accountAdjustments, next.accountAdjustments),
    cases: reuseArray(previous.cases, next.cases),
    allPayments: reuseArray(previous.allPayments, next.allPayments),
    caseNotes: reuseRecord(previous.caseNotes, next.caseNotes),
    caseAttachments: reuseRecord(previous.caseAttachments, next.caseAttachments),
    qcInspections: reuseArray(previous.qcInspections, next.qcInspections),
    savedVouchers: reuseArray(previous.savedVouchers, next.savedVouchers),
    journalEntries: reuseArray(previous.journalEntries, next.journalEntries),
    auditEvents: reuseArray(previous.auditEvents, next.auditEvents),
    reconciliationItems: reuseArray(previous.reconciliationItems, next.reconciliationItems),
  };
  const unchanged = (Object.keys(stable) as (keyof ClinicScopeResult)[])
    .every((key) => stable[key] === previous[key]);
  return unchanged ? previous : stable;
}

/**
 * View id → the permission that opens it.
 *
 * This map used to live in the rail, so it only governed the rail: the header
 * menu, dashboard cards, notifications, Jarvis and the voice shell all called
 * `setCurrentView` directly. The map and the check now sit beside the one
 * guarded setter, and the rail reads the same answer for its disabled state.
 */
export const NAV_ACTION: Record<string, string> = {
  dashboard: 'dashboard:view',
  cases: 'cases:view',
  labs: 'clinics:view',
  billing: 'billing:view',
  'print-invoices': 'billing:view',
  expenses: 'billing:view',
  catalog: 'catalog:view',
  notifications: 'notifications:view',
  settings: 'settings:view',
};

/**
 * The permission a view needs. Reports view ids resolve through their own
 * declaration (the tab ids are owned by financeTabs.ts and must not be spelled
 * again here); an unknown id is treated as the dashboard.
 */
export const navActionFor = (view: string): string =>
  NAV_ACTION[view] ?? (reportsTabForView(view) ? 'reports:view' : 'dashboard:view');

/** May this user open this view? The single answer every caller shares. */
export const canNavigate = (user: UserProfile | null | undefined, view: string): boolean =>
  can(user, navActionFor(view));

/* ─── Case-number reservation (CASE-08) ────────────────────────────────────
   A case number is never re-issued. Permanent deletion keeps the linked
   invoice (the money trail) and that invoice carries a COPY of the case
   number, so the minter's floor must read the invoice list too, not just the
   live cases. Two creations inside one render window also used to collide:
   both read the same React state array. This sits ABOVE render state, like
   `invoiceNumbering.ts`, so every mint raises the high-water mark. */
let highestCaseIssued = 0;

const caseSeq = (number?: string): number => {
  const match = /DS-(\d+)/.exec(number || '');
  return match ? parseInt(match[1], 10) : 0;
};

const reserveCaseFloor = (numbers: (string | undefined)[]): void => {
  for (const number of numbers) {
    const seq = caseSeq(number);
    if (seq > highestCaseIssued) highestCaseIssued = seq;
  }
};

/**
 * The fields `updateLab` may write.
 *
 * It used to merge any `Partial<DentalLab>`, so a caller (or an LLM-supplied
 * field name that reached VoiceShell) could rewrite `id`/`person_id` or push
 * a string into `opening_balance`. Identity is never a partial update, and the
 * two balance columns are the only money here, so they are validated.
 * `notes` and the balance pair are listed because the clinic editor and the
 * ledger's "clear opening balance" flow legitimately write them.
 */
const LAB_UPDATABLE_FIELDS = [
  'name', 'contact_person', 'phone', 'email', 'address', 'city', 'doctor_name',
  'notes', 'opening_balance', 'opening_balance_type',
] as const satisfies readonly (keyof DentalLab)[];

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentView, setCurrentView] = useState<string>('dashboard');

  // RBAC v4: roles are data. Built-in baselines stay defined in code
  // (ROLE_BASELINE); custom roles load from the roles table and register their
  // baseline ticks so permission fallbacks resolve before any user mapping.
  const [roles, setRoles] = useState<RoleDef[]>(() => {
    try {
      const rows = rolesRepo.all() as RoleDef[];
      rows.forEach((r) => { if (!r.is_system) setCustomRoleBaseline(r.name, r.permissions); });
      return rows;
    } catch { return []; }
  });

  const [users, setUsers] = useState<UserProfile[]>(() => {
    if (dbMirror['users']) return dbMirror['users'] as UserProfile[];
    // Read the live engine directly. The legacy localStorage-backed service
    // always returned empty here, which resurfaced the first-run setup form
    // on every relaunch even though the created admin was persisted.
    return (usersRepo.all() as UserRow[])
      .filter((u) => !u.is_hidden)
      .map((row) => {
        const safe = { ...row } as Record<string, unknown>;
        delete safe.password_hash;
        delete safe.password_salt;
        delete safe.password;
        safe.isSuperAdmin = !!row.is_super_admin;
        safe.clinic_ids = userClinicsRepo.idsForUser(row.id);
        let perms = userPermissionsRepo.forUser(row.id);
        if (!perms.length && !userPermissionsRepo.exists(row.id) && !row.is_super_admin) {
          const baseline = roleBaselineFor(row.role);
          if (baseline.length) {
            try { userPermissionsRepo.setForUser(row.id, baseline); } catch { /* best-effort */ }
            perms = baseline;
          }
        }
        safe.permissions = row.is_super_admin ? ROLE_BASELINE['Super Admin'] : perms;
        return safe as unknown as UserProfile;
      });
  });

  const [user, setUser] = useState<UserProfile | null>(null);

  /* No session restore at boot. The data key is memory-only, so a reloaded
     page cannot read the database anyway; bringing a session back would only
     put an operator in front of a locked engine. A reload always starts at the
     sign-in screen, which unlocks the database with a password. */

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCaseForModal, setSelectedCaseForModal] = useState<DentalCase | null>(null);

  // Helper for generating unique IDs
  // Stable identity: many other handlers and domain hooks take this as an
  // input, so a fresh closure per render would cascade into their deps.
  const genId = useCallback((prefix: string): string => {
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ? `${prefix}-${uuid}` : `${prefix}-${Date.now()}-${randomToken(9)}`;
  }, []);

  // Same write-guard shape as useAuthDomain's dbWrite: no-op until the engine
  // is live, and never lets a repo throw into the render path.
  const dbWrite = useCallback((fn: () => void): void => {
    if (!isDatabaseReady()) return;
    try {
      fn();
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error('[cutover] DB write failed:', e?.message || e);
    }
  }, []);

  // ── RBAC v4: custom roles (Super Admin only surfaces; service checks here) ──
  const addRole = (name: string, description: string, permissions: string[]): RoleDef | undefined => {
    const clean = (name || '').trim();
    if (!clean) return undefined;
    if (roles.some((r) => r.name.toLowerCase() === clean.toLowerCase())) return undefined;
    const id = genId('role');
    const created_at = getTodayStr();
    const row: RoleDef = { id, name: clean, description, permissions, is_system: false, created_at };
    try { dbWrite(() => rolesRepo.insert({ id, name: clean, description, permissions, is_system: false, created_at })); } catch { /* best-effort */ }
    setCustomRoleBaseline(clean, permissions);
    setRoles((prev) => [...prev, row]);
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'role.created',
        entity_type: 'role',
        entity_id: id,
        entity_ref: clean,
        new_state: { permissions_count: permissions.length },
      });
      setAuditEvents((prev) => [
        { id: `aud-${Date.now()}`, timestamp: new Date().toISOString(), actor: user?.name || 'System', action: 'role.created', entity_type: 'role', entity_id: id, entity_ref: clean, new_state: { permissions_count: permissions.length } },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
    return row;
  };

  const updateRole = (id: string, patch: { name?: string; description?: string; permissions?: string[] }): void => {
    const existing = roles.find((r) => r.id === id);
    if (!existing || existing.is_system) return; // built-ins are code-defined; keep them locked
    const next = { ...existing, ...patch, name: patch.name?.trim() || existing.name };
    if (patch.name && roles.some((r) => r.id !== id && r.name.toLowerCase() === next.name.toLowerCase())) return;
    // Users referencing the old name follow the rename.
    try { dbWrite(() => rolesRepo.update(id, { name: next.name, description: next.description, permissions: next.permissions })); } catch { /* best-effort */ }
    if (patch.name) {
      try { dbWrite(() => rolesRepo.reassignUsers(existing.name, next.name)); } catch { /* best-effort */ }
      setUsers((prev) => prev.map((u) => (u.role === existing.name ? { ...u, role: next.name } : u)));
      if (user?.role === existing.name) setUser((prev) => (prev ? { ...prev, role: next.name } : prev));
    }
    setCustomRoleBaseline(next.name, next.permissions);
    setRoles((prev) => prev.map((r) => (r.id === id ? next : r)));
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'role.updated',
        entity_type: 'role',
        entity_id: id,
        entity_ref: next.name,
        old_state: { name: existing.name, permissions: existing.permissions },
        new_state: { name: next.name, permissions: next.permissions },
      });
      setAuditEvents((prev) => [
        { id: `aud-${Date.now()}`, timestamp: new Date().toISOString(), actor: user?.name || 'System', action: 'role.updated', entity_type: 'role', entity_id: id, entity_ref: next.name, new_state: { name: next.name } },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
  };

  const deleteRole = (id: string): boolean => {
    const existing = roles.find((r) => r.id === id);
    if (!existing || existing.is_system) return false;
    const inUse = users.filter((u) => u.role === existing.name).length;
    if (inUse > 0) return false; // caller surfaces the message
    try { dbWrite(() => rolesRepo.delete(id)); } catch { /* best-effort */ }
    setRoles((prev) => prev.filter((r) => r.id !== id));
    try {
      auditRepo.log({
        actor: user?.name || 'System',
        action: 'role.deleted',
        entity_type: 'role',
        entity_id: id,
        entity_ref: existing.name,
        old_state: { permissions: existing.permissions },
      });
      setAuditEvents((prev) => [
        { id: `aud-${Date.now()}`, timestamp: new Date().toISOString(), actor: user?.name || 'System', action: 'role.deleted', entity_type: 'role', entity_id: id, entity_ref: existing.name },
        ...prev,
      ]);
    } catch { /* audit is best-effort */ }
    return true;
  };

  // Login backoff state (session-only, per username; see login())
  /* Loaded from the persisted store: a reload must not reset the lockout. */
  const loginBackoffState = useRef<Map<string, { count: number; lastFail: number; until: number }>>(backoffStore());

  // Persistent Collections — hydrated from the SQLite mirror at mount.
  // Legacy dsw_* keys are read ONLY by the one-time legacyMigrator; the app's
  // active persistence layer is SQLite alone.
  // Cases + billing domains live in their own hooks (same surface, same
  // hydration order); settings in useSettingsDomain. Persistence and the
  // restore/wipe flows below are unchanged — they consume the identical names.
  const {
    cases, setCases, labs, setLabs, caseTypes, setCaseTypes,
    caseAttachments, setCaseAttachments, caseNotes, setCaseNotes,
    qcInspections, setQcInspections,
  } = useCasesDomain();
  const {
    invoices, setInvoices, notifications, setNotifications,
    savedVouchers, setSavedVouchers, advancePayments, setAdvancePayments,
    accountAdjustments, setAccountAdjustments, journalEntries, setJournalEntries,
    auditEvents, setAuditEvents: setAuditEventsRaw, reconciliationItems, setReconciliationItems,
  } = useBillingDomain();

  /* SQLite keeps the newest 10,000 audit events; React mirrors only the newest
     AUDIT_MIRROR_CAP. Each row can carry before/after snapshots, and the sync
     merge re-sends every mirrored row on an audit change, so a full mirror
     costs memory at boot and statements on every save. */
  const setAuditEvents: React.Dispatch<React.SetStateAction<AuditEvent[]>> = useCallback((action) => {
    setAuditEventsRaw((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      if (!Array.isArray(next) || next.length <= AUDIT_MIRROR_CAP) return next;
      const ordered = next.every(
        (e, i) => i === 0 || String(next[i - 1]?.timestamp ?? '') >= String(e?.timestamp ?? ''),
      )
        ? next
        : [...next].sort((a, b) => String(b?.timestamp ?? '').localeCompare(String(a?.timestamp ?? '')));
      return ordered.slice(0, AUDIT_MIRROR_CAP);
    });
  }, [setAuditEventsRaw]);

  // Notification list management + voucher logging live in their own domain
  // hooks (audit F2) — same surface AppContext exposed before the split.
  const {
    pushNotifications,
    markNotificationRead, markNotificationUnread, markAllNotificationsRead,
    clearReadNotifications, clearAllNotifications,
    archiveNotification, restoreNotification,
    deleteNotification, addNotification,
  } = useNotificationsDomain(setNotifications, (count) =>
    showToast(`Removed ${count} notification(s)`, 'info'),
  );

  const { saveVoucherToSystem } = useVoucherLogging({
    savedVouchers,
    setSavedVouchers,
    setCaseNotes,
    actorName: user ? user.name : 'Super Admin',
    onWorkflowTrigger: (event, payload) => triggerAgentWorkflow(event, payload),
  });

  // Agents/agent-workflow listener simulation (see triggerAgentWorkflow below).

  const [templates, setTemplates] = useState<CaseTemplate[]>(() => dbRows('templates', () => caseTemplatesRepo.all() as unknown as CaseTemplate[]));
  const [labContacts, setLabContacts] = useState<LabContact[]>(() => dbRows('labContacts', () => labContactsRepo.all() as LabContact[]));
  const [labAddresses, setLabAddresses] = useState<LabAddress[]>(() => dbRows('labAddresses', () => labAddressesRepo.all() as LabAddress[]));
  const [pricingOverrides, setPricingOverrides] = useState<LabPricingOverride[]>(() => dbRows('pricingOverrides', () => labPricingOverridesRepo.all() as LabPricingOverride[]));
  const [labReviews, setLabReviews] = useState<LabReview[]>(() => dbRows('labReviews', () => labReviewsRepo.all() as LabReview[]));
  const [doctorPreferences, setDoctorPreferences] = useState<DoctorPreferredLab[]>(() => dbRows('doctorPreferences', () => doctorPreferredLabsRepo.all() as DoctorPreferredLab[]));
  // Settings domain (branding + preferences) lives in useSettingsDomain —
  // identical surface, same SQLite write-through behavior. The signed-in
  // user threads through so preferences hydrate/save per user (D4).
  const { brandingSettings, setBrandingSettings, userPreferences, setUserPreferences } = useSettingsDomain(user);

  // D7 — the stored accent is the single source of truth for `--brand-600`.
  // Applied on boot and on every change (including the login rehydrate, which
  // replaces brandingSettings wholesale), so a swatch change repaints instantly.
  useEffect(() => {
    applyBrandColor(brandingSettings?.primaryColor);
  }, [brandingSettings?.primaryColor]);

  // ─── Deferred hydration: attachments + audit history ───
  // These two collections hold the heavy payloads (base64 file data and JSON
  // before/after snapshots). Reading them before first paint delayed every
  // launch, so they load right after mount instead. The sync effect adopts
  // them as its synced baseline: they just came from SQLite, so loading them
  // writes nothing back until the user changes them.
  const deferredCollectionsRef = useRef<{
    auditEvents: AuditEvent[];
    caseAttachments: Record<string, CaseAttachment[]>;
  } | null>(null);
  const deferredHydratedRef = useRef(false);
  useEffect(() => {
    if (deferredHydratedRef.current || !isDatabaseReady()) return;
    let cancelled = false;
    (async () => {
      // Move inline attachment bytes out of SQLite first (resumable, skipped
      // when every row already has a blob_ref). Then load the rows: legacy
      // inline rows keep their data URL, external rows load and decrypt their
      // blob from the attachment store.
      try {
        const moved = await externalizeAttachments(getDatabase());
        if (moved.moved > 0 || moved.failed > 0 || moved.skipped > 0) {
          // eslint-disable-next-line no-console
          console.info('[attachments] externalized:', moved);
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[attachments] externalization skipped:', e);
      }
      try {
        // Only the newest rows are mirrored: SQLite keeps the full retention
        // window (10,000) and the sync merge re-sends every mirrored row.
        const loadedAudit = auditRepo.recent(AUDIT_MIRROR_CAP) as AuditEvent[];
        // Metadata only: attachment bytes stay in the blob store and load on
        // demand when a case's attachments panel opens. The files are the
        // largest part of the database and must not sit in React state.
        const loadedMap = attachmentRowsToMirrorMeta(attachmentsRepo.all());
        if (cancelled) return;
        deferredHydratedRef.current = true;
        deferredCollectionsRef.current = { auditEvents: loadedAudit, caseAttachments: loadedMap };
        setAuditEvents(loadedAudit);
        setCaseAttachments(loadedMap);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[cutover] deferred hydration unavailable:', e);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // ─── SQLite write-through sync (replaces all dsw_* localStorage writes) ───
  // React state = UI mirror; SQLite = authoritative store.
  //
  // The FIRST effect run happens right after hydration: every collection was
  // just read from SQLite, so writing them all back (full rebuild + full
  // database save) is pure startup cost. It is primed as already-synced; any
  // later state change syncs normally against it.
  const syncPrimed = React.useRef(false);
  useEffect(() => {
    const collections = {
      cases, labs, caseTypes, invoices, advancePayments, accountAdjustments,
      journalEntries, reconciliationItems, notifications, savedVouchers, auditEvents,
      templates, labContacts, labAddresses, pricingOverrides, labReviews, doctorPreferences,
      caseNotes, caseAttachments, qcInspections,
    };
    if (!syncPrimed.current) {
      syncPrimed.current = true;
      primeSyncedCollections(collections);
      return;
    }
    if (deferredCollectionsRef.current) {
      // Deferred collections were just read from SQLite: adopt them as the
      // synced baseline so loading them does not trigger a write-back.
      markCollectionsSynced(deferredCollectionsRef.current);
      deferredCollectionsRef.current = null;
    }
    syncCollectionsToDb(collections);
  }, [
    cases, labs, caseTypes, invoices, advancePayments, accountAdjustments,
    journalEntries, reconciliationItems, notifications, savedVouchers, auditEvents,
    templates, labContacts, labAddresses, pricingOverrides, labReviews, doctorPreferences,
    caseNotes, caseAttachments, qcInspections,
  ]);  // Settings persist ONLY into the namespaced settings store (SQLite) —
  // handled inside useSettingsDomain (single source of truth).

  // Idle garbage collection: delete attachment blobs that no attachments row
  // references any more (deleted attachments, replaced uploads). Debounced so
  // it runs after the sync that removes the row has reached SQLite.
  useEffect(() => {
    if (!isDatabaseReady()) return;
    const timer = setTimeout(() => {
      try {
        void pruneOrphanAttachmentBlobs(getDatabase()).catch(() => { /* best effort */ });
      } catch { /* best effort */ }
    }, 6000);
    return () => clearTimeout(timer);
  }, [caseAttachments]);

  // ─── Auto-archive sweep (boot-time) ───
  // Delivered cases older than 30 days (by delivery_date — the Archive tab's
  // age basis; there is no delivered_at timestamp on a case) are archived
  // automatically once per session. Setting the fields here is the whole
  // persistence story: the write-through sync above rewrites the SQLite
  // `cases` table from this state. Runs only when the pref is on (undefined
  // counts as on — it is the default), the database is ready, and cases have
  // hydrated (dbMirror check distinguishes first render from post-boot).
  const autoArchiveRanRef = useRef(false);
  useEffect(() => {
    if (autoArchiveRanRef.current) return;
    if (!isDatabaseReady()) return;
    if (userPreferences?.auto_archive_completed_cases === false) return;
    if (!dbMirror['cases']) return; // wait for hydration
    autoArchiveRanRef.current = true; // decide-once: reruns would re-archive restored cases
    const today = new Date(`${getTodayStr()}T00:00:00`);
    const due = selectCasesToAutoArchive(cases, today);
    if (due.length === 0) return;
    // Local wall-clock stamp. toISOString() converts to UTC, so between 00:00
    // and 05:00 PKT this wrote YESTERDAY's date into archived_at/updated_at —
    // the window a clinic actually closes its books in.
    const stamp = getNowStamp();
    const dueIds = new Set(due.map((c) => c.id));
    setCases((prev) =>
      prev.map((c) =>
        dueIds.has(c.id) && !c.archived_at
          ? { ...c, archived_at: stamp, updated_at: stamp }
          : c,
      ),
    );
    showToast(
      `Auto-archive: ${due.length} delivered case${due.length === 1 ? '' : 's'} older than 30 days moved to the archive`,
      'success',
    );
  }, [cases, userPreferences]);

  // ─── Integrity self-check (boot-time + after every system reset) ───
  // Reads FK pragma, orphan rows, ledger balance and invoice-journal coverage.
  // Runs once per session after hydration (nonce 0) and again whenever a reset
  // bumps the nonce — a reset that leaves a money row behind has to SAY so.
  // The result lands in provider state so Settings → Database & Backup can
  // display it without its own boot scan, and a failing post-boot re-check
  // raises a toast naming the failed checks instead of surviving silently.
  //
  // Declared BELOW the write-through sync effect on purpose: in the commit that
  // follows a reset, React runs effects in declaration order, so the sync has
  // already rewritten the tables before the check reads them.
  const [integrityReport, setIntegrityReport] = useState<IntegrityReport | null>(null);
  const [integrityNonce, setIntegrityNonce] = useState(0);
  const integrityRunsRef = useRef(0);
  const integrityScanScheduledRef = useRef(false);
  useEffect(() => {
    if (!isDatabaseReady()) return;
    if (!dbMirror['cases']) return; // wait for hydration
    const run = () => {
      integrityScanScheduledRef.current = false;
      const report = runIntegrityCheckSafe();
      setIntegrityReport(report);
      // Runs > 0 means this is a re-check (i.e. after a reset), not the boot scan.
      if (integrityRunsRef.current > 0 && report && !report.ok) {
        const failed = report.findings.filter((f) => !f.ok).map((f) => f.check);
        showToast(
          `Reset finished, but the integrity self-check failed: ${failed.join('; ')}. See Settings → Database & Backup.`,
          'error',
        );
      }
      integrityRunsRef.current += 1;
    };
    // The boot scan is full-table work whose result only feeds Settings, so
    // it waits for idle instead of running right after the first paint. A
    // reset re-check (nonce > 0) runs immediately.
    if (integrityNonce === 0 && !integrityRunsRef.current && typeof requestIdleCallback === 'function') {
      if (!integrityScanScheduledRef.current) {
        integrityScanScheduledRef.current = true;
        requestIdleCallback(() => {
          if (integrityScanScheduledRef.current) run();
        }, { timeout: 2000 });
      }
      return;
    }
    run();
  }, [integrityNonce]);

  /** Re-run the integrity self-check (called after a system reset). */
  const runIntegritySelfCheck = useCallback(() => setIntegrityNonce((n) => n + 1), []);

  // ─── Sync-failure surfacing + ledger backfill sweep ───
  // Migration 012 backfills issuance journals for invoices that predate the
  // journal wiring, but the whole-table sync rewrites invoices from state —
  // so the backfilled journal_id must ALSO land in React state or the next
  // sync wipes the pairing. Runs once per session after hydration; charges
  // only when the backfill actually created a journal (012 stamps it).
  const ledgerBackfillRanRef = useRef(false);
  useEffect(() => {
    if (ledgerBackfillRanRef.current) return;
    if (!isDatabaseReady()) return;
    if (!dbMirror['cases']) return; // wait for hydration
    ledgerBackfillRanRef.current = true;
    if (invoices.some((i) => !i.journal_id)) {
      const byRef = new Map<string, string>();
      for (const j of journalEntries) {
        if (j.event_type === 'invoice_issued' && j.reference_id && !byRef.has(j.reference_id)) {
          byRef.set(j.reference_id, j.id);
        }
      }
      // Invoices that already have a matching journal: stamp the pairing so
      // the whole-table sync does not wipe it.
      const stampIds = new Set(invoices.filter((i) => !i.journal_id && byRef.has(i.id)).map((i) => i.id));
      if (stampIds.size > 0) {
        setInvoices((prev) => prev.map((i) => (stampIds.has(i.id) && !i.journal_id ? { ...i, journal_id: byRef.get(i.id)! } : i)));
      }
      // Invoices with NO journal at all (legacy / imported / pre-wiring): build
      // one now, so the ledger invariant holds and the integrity self-check
      // stops reporting them. Mirrors migration 012, but runs at boot so a
      // late-arriving unjournaled invoice is still covered.
      const missing = invoices.filter((i) => !i.journal_id && !byRef.has(i.id));
      if (missing.length > 0) {
        const newJournals: JournalEntry[] = [];
        const journalByInvoice = new Map<string, string>();
        for (const inv of missing) {
          try {
            const journal = buildInvoiceJournal(inv, user ? user.name : 'System');
            newJournals.push(journal);
            journalByInvoice.set(inv.id, journal.id);
          } catch { /* skip unbuildable invoices (e.g. zero amount) */ }
        }
        if (newJournals.length > 0) {
          setJournalEntries((prev) => [...newJournals, ...prev]);
          const affected = new Set(newJournals.map((j) => j.reference_id).filter(Boolean) as string[]);
          setInvoices((prev) => prev.map((i) => (affected.has(i.id) && !i.journal_id ? { ...i, journal_id: journalByInvoice.get(i.id)! } : i)));
          // Re-run the integrity self-check once the sync has had a chance to
          // flush the new journals to SQLite.
          setTimeout(() => { try { runIntegritySelfCheck(); } catch { /* noop */ } }, 1500);
        }
      }
    }
  }, [invoices, journalEntries]);

  // One-time legacy sweep: business data lives in SQLite only. Once the
  // migrator marker is set (import done), every other dsw_* key is dead
  // weight — remove it. Keys that are still live (browser persistence
  // snapshot, dirty flag, session token, remember-me, the marker itself)
  // are preserved.
  useEffect(() => {
    if (!isDatabaseReady()) return;
    try {
      if (!localStorage.getItem('dsw_legacy_migration_done')) return;
      const preserve = new Set([
        'dsw_sqlite_snapshot',
        'dsw_sqlite_dirty',
        'dsw_session_token',
        'dsw_remember_user',
        'dsw_legacy_migration_done',
        /* The wrapped data keys and the pre-migration copy are the database's
           only companions: sweeping them would leave an encrypted file no
           password could open. */
        'dsw_auth_index',
        'dsw_sqlite_snapshot.premigration',
      ]);
      const stale: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('dsw_') && !preserve.has(k)) stale.push(k);
      }
      stale.forEach((k) => {
        try { localStorage.removeItem(k); } catch { /* ignore */ }
      });
      if (stale.length > 0) {
        // eslint-disable-next-line no-console
        console.info(`[cutover] removed ${stale.length} legacy dsw_* key(s) — SQLite is the only store`);
      }
    } catch { /* storage unavailable — nothing to sweep */ }

    // Defense in depth for restore (audit S2): authorization here is UI-only,
    // so the destructive service re-checks the signed-in user's authority
    // rather than trusting the Settings tab to stay hidden.
    setBackupAuthorizationUser(user);
  }, [user]);

  // Session state lives in the SQLite `sessions` table. sessionStorage caches
  // only the opaque token (never the user object, never a password) for the
  // life of this tab.
  useEffect(() => {
    if (!isDatabaseReady()) return;
    void (async () => {
      try {
        if (user) {
          sessionsRepo.purgeExpired();
          sessionsRepo.deleteLegacy();
          const raw = readSessionToken();
          const hash = raw ? await hashSessionToken(raw) : null;
          const valid = hash ? sessionsRepo.findValid(hash) : undefined;
          if (!valid || valid.user_id !== user.id) {
            if (hash) sessionsRepo.delete(hash);
            const newToken: string =
              (crypto as any)?.randomUUID?.() ??
              `sess-${Date.now()}-${randomToken()}`;
            // toISOString() is CORRECT here, unlike every other stamp in this file: a
            // session expiry is an absolute instant compared against Date.now(),
            // never a calendar day shown to a user. Switching it to a local-day
            // helper would make the expiry silently depend on the operator's
            // timezone. See utils/dateUtils.ts for the rule this file otherwise
            // follows.
            sessionsRepo.create(
              await hashSessionToken(newToken),
              user.id,
              new Date(Date.now() + 30 * 86400000).toISOString(),
            );
            /* The token is tab-scoped: a reload starts locked at the sign-in
               screen, so there is nothing a longer-lived token could restore. */
            writeSessionToken(newToken);
          }
        } else {
          const raw = readSessionToken();
          if (raw) {
            sessionsRepo.delete(await hashSessionToken(raw));
            clearSessionToken();
          }
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[session] persist failed:', e);
      }
    })();
  }, [user]);

  /* Live session enforcement and sliding expiry.
   *
   * The token used to be checked only at boot and when `user` changed, so a
   * session revoked elsewhere (a privilege change deletes every row) or one
   * that expired while the app stayed open kept working until a reload.
   * Re-checking on window focus / tab visibility and every five minutes
   * closes that gap; an invalid or foreign token signs the operator out.
   *
   * Activity slides the 30-day window forward (at most once an hour), because
   * the window is meant to be "30 days unused", not "30 days since login".
   */
  useEffect(() => {
    if (!user || !isDatabaseReady()) return;
    const tokenOf = () => readSessionToken();
    let lastRenew = 0;
    /* Both lookups hash the presented token first - the table stores hashes. */
    const renew = () => {
      const token = tokenOf();
      if (!token) return;
      const nowMs = Date.now();
      if (nowMs - lastRenew < 60 * 60 * 1000) return;
      lastRenew = nowMs;
      void hashSessionToken(token)
        .then((hash) => sessionsRepo.touch(hash, new Date(nowMs + 30 * 86400000).toISOString()))
        .catch(() => { /* a failed touch only shortens the window */ });
    };
    const enforce = () => {
      const token = tokenOf();
      if (!token) {
        // A forced sign-out drops the data key with the session.
        lockAtRest();
        setUser(null);
        return;
      }
      void hashSessionToken(token)
        .then((hash) => {
          let sess: { user_id: string } | undefined;
          try {
            sess = sessionsRepo.findValid(hash);
          } catch {
            return; // a database hiccup is not proof of logout
          }
          if (!sess || sess.user_id !== user.id) {
            clearSessionToken();
            lockAtRest();
            setUser(null);
          }
        })
        .catch(() => { /* cannot hash: not proof of logout */ });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') enforce();
    };
    const activity = () => renew();
    const events = ['mousedown', 'keydown', 'touchstart', 'wheel'];
    events.forEach((e) => window.addEventListener(e, activity, { passive: true }));
    window.addEventListener('focus', enforce);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(enforce, 5 * 60 * 1000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, activity));
      window.removeEventListener('focus', enforce);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [user]);

  // Global Toast
  const [toast, setToast] = useState<{ id: string; message: string; type: 'success' | 'error' | 'info' | 'warning' } | null>(null);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info' | 'warning' = 'success') => {
    const id = `toast-${Date.now()}`;
    setToast({ id, message, type });
  }, []);

  const hideToast = useCallback(() => {
    setToast(null);
  }, []);

  /* The one way into a view. Every caller - rail, header, dashboard cards,
     notifications, Jarvis, voice - receives this through the context, so a
     view permission cannot depend on which surface asked. The raw setter is
     still handed to useAuthDomain: the post-login redirect runs in the render
     where the new user does not exist yet, so a guard there would deny every
     sign-in. */
  const navigate = useCallback((view: string) => {
    if (!user || !canNavigate(user, view)) {
      showToast(deniedTooltip, 'error');
      return;
    }
    setCurrentView(view);
  }, [user, showToast]);

  /* State can still move outside navigate(): the sign-in redirect runs in the
     render before the new user exists (so useAuthDomain keeps the raw setter),
     and an administrator can edit a signed-in user's permissions. Reconcile
     after the fact so a view the role cannot open never stays on screen. */
  useEffect(() => {
    if (user && !canNavigate(user, currentView)) {
      setCurrentView('dashboard');
      showToast(deniedTooltip, 'error');
    }
  }, [user, currentView, showToast]);

  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => {
        setToast(null);
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  // Auth, user management, and backup/restore/wipe orchestration live in
  // useAuthDomain (audit F2 continuation) - same surface as before.
  /* The one-time encryption migration fills this with the accounts that must
     be told they need a password reset. The dialog it drives cannot be closed
     before the administrator acknowledges the list. */
  const [atRestMigration, setAtRestMigration] = useState<{ accounts: { id: string; name: string; username: string }[] } | null>(null);
  const acknowledgeAtRestMigration = useCallback(() => setAtRestMigration(null), []);

  const {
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
    wipeAllData,
  } = useAuthDomain({
    user,
    setUser,
    users,
    setUsers,
    setCurrentView,
    loginBackoffState,
    showToast,
    genId,
    onAtRestMigration: (accounts) => setAtRestMigration({ accounts }),
    snapshot: {
      cases, labs, caseTypes, invoices, notifications, templates, labContacts,
      labAddresses, pricingOverrides, labReviews, doctorPreferences, userPreferences,
      caseAttachments, caseNotes, brandingSettings, savedVouchers, advancePayments,
      accountAdjustments, journalEntries, auditEvents, reconciliationItems, users, qcInspections,
    },
    setCases, setLabs, setCaseTypes, setInvoices, setAdvancePayments, setAccountAdjustments,
    setJournalEntries, setAuditEvents, setReconciliationItems, setNotifications, setTemplates,
    setLabContacts, setLabAddresses, setPricingOverrides, setLabReviews, setDoctorPreferences,
    setUserPreferences, setBrandingSettings, setSavedVouchers, setCaseAttachments, setCaseNotes,
    setQcInspections,
    refreshIntegrityReport: runIntegritySelfCheck,
  });

  /* The locked boot screen already proved this password against the auth
     index; hand it to the ordinary sign-in once so the active-account check,
     session row and routing run exactly as a typed login. takePendingSignIn()
     consumes it, so StrictMode's double mount cannot sign in twice.

     `signingIn` keeps the boot splash up until that sign-in settles - without
     it the app painted the login page for a frame between the unlock and the
     routed session. The initializer PEEKS (pure under StrictMode's double
     invoke); only the effect consumes. */
  const [signingIn, setSigningIn] = useState(() => !!peekPendingSignIn());
  useEffect(() => {
    const pending = takePendingSignIn();
    if (!pending) return;
    void login(pending.username, pending.password, false).finally(() => setSigningIn(false));
    // One shot after the boot that unlocked the engine; login is re-created every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  const deleteSavedVoucher = useCallback((id: string) => {
    setSavedVouchers((prev) => prev.filter((v) => v.id !== id));
  }, [setSavedVouchers]);

  // Branding updates
  const updateBrandingSettings = useCallback((updates: Partial<BrandingSettings>) => {
    setBrandingSettings((prev) => ({ ...prev, ...updates }));
  }, [setBrandingSettings]);

  // Computed Values
  /* Reactive day: a provider render is not guaranteed when the clock crosses
     midnight, so `todayStr` comes from the hook that owns the midnight timer
     (and re-reads on wake). Overdue badges and the notification sweeps below
     depend on it, and used to keep yesterday until an unrelated state change. */
  const todayStr = useToday();

  /* Machine-alert ids the operator already read or cleared. Loaded once from
     app_meta (which history pruning never touches) so a cleared alert whose
     row was pruned is not regenerated as new by the reminder sweeps. */
  const dismissedAlertIdsRef = useRef<Set<string> | null>(null);
  if (!dismissedAlertIdsRef.current) dismissedAlertIdsRef.current = loadDismissedAlertIds();

  /* Memoised: these are O(rows) and the provider re-renders on every state
     change anywhere in the app, not just when their inputs move. */
  const unreadCount = useMemo(
    () => (notifications || []).filter((n) => !n.is_read && !n.is_archived).length,
    [notifications],
  );

  const overdueCount = useMemo(
    () =>
      (cases || []).filter((c) => {
        if (!c || c.status === 'delivered' || c.status === 'cancelled') return false;
        return (c.delivery_date || '') < todayStr;
      }).length,
    [cases, todayStr],
  );

  // D1 — Settings → Notifications announces a cadence change; bumping a counter
  // re-runs both sweeps below so the new cadence applies at once.
  const [notifConfigRev, setNotifConfigRev] = useState(0);
  useEffect(() => {
    const bump = () => setNotifConfigRev((n) => n + 1);
    window.addEventListener(NOTIFICATION_CONFIG_CHANGED, bump);
    return () => window.removeEventListener(NOTIFICATION_CONFIG_CHANGED, bump);
  }, []);

  // Auto-generate overdue case alerts. D1: the sweep honours the cadence the
  // admin set in Settings → Notifications (read straight from the repo so the
  // sweep never depends on a render-scope snapshot going stale).
  useEffect(() => {
    const cadence = readNotificationCadence();
    const alerts = withoutDismissedAlerts(
      buildOverdueAlerts(cases || [], todayStr, (c) => `notif-overdue-${c.id}`, cadence),
      dismissedAlertIdsRef.current!,
    );

    if (alerts.length > 0) {
      // Dedupe INSIDE the updater: the render-scope `notifications` snapshot
      // goes stale across the rapid re-renders/StrictMode double-invokes this
      // effect fires on, which used to re-insert the same deterministic ids
      // (`notif-overdue-<caseId>`) twice — and a duplicate id aborts the whole
      // SQLite sync transaction, silently stopping ALL persistence.
      setNotifications((prev) => prependUniqueNotifications(prev, alerts));
    }
  }, [cases, todayStr, notifConfigRev]);

  // Auto-generate unpaid-invoice reminders: one per invoice while its due date
  // is today or past — the app's real, local "payment trigger". Because the
  // alert id is invoice-keyed, once a payment logs, the alert disappears.
  useEffect(() => {
    const alerts = withoutDismissedAlerts(
      buildUnpaidInvoiceAlerts(
        invoices || [],
        todayStr,
        (inv) => `notif-unpaid-${inv.id}`,
        readNotificationCadence('pending_payment'),
      ),
      dismissedAlertIdsRef.current!,
    );
    if (alerts.length > 0) {
      setNotifications((prev) => prependUniqueNotifications(prev, alerts));
    }
  }, [invoices, todayStr, notifConfigRev]);

  // Third sweep: ESCALATION. Settings → Notifications has always offered
  // "Escalate unresolved reminders", "escalate after N days" and a repeat
  // interval; all three were saved and audited and read by nothing, so the
  // `escalation` notification kind could never be produced. This is what makes
  // those three controls mean something. Ids are invoice+interval-bucket, so a
  // re-run on the same day is a no-op.
  useEffect(() => {
    const alerts = withoutDismissedAlerts(
      buildEscalationAlerts(
        invoices || [],
        todayStr,
        (inv, bucket) => `notif-escalation-${inv.id}-${bucket}`,
        readEscalationRule(),
      ),
      dismissedAlertIdsRef.current!,
    );
    if (alerts.length > 0) {
      setNotifications((prev) => prependUniqueNotifications(prev, alerts));
    }
  }, [invoices, todayStr, notifConfigRev]);

  // Reconciliation: the sweeps above only ADD, so an alert whose cause is
  // gone (case delivered, invoice paid) used to live forever - growing the
  // synced database and filling the inbox with stale reminders. This removes
  // exactly the machine alerts that no longer apply and caps the history.
  // Same array when nothing changed, so no useless sync is triggered.
  useEffect(() => {
    const liveCaseIds = new Set(
      (cases || [])
        .filter((c) => c.status !== 'delivered' && c.status !== 'cancelled')
        .map((c) => c.id),
    );
    const chaseableInvoiceIds = new Set(
      (invoices || [])
        .filter((i) => invoiceBalanceDue(i) > 0 && i.status_v2 !== 'voided')
        .map((i) => i.id),
    );
    setNotifications((prev) => pruneResolvedAlerts(prev, { liveCaseIds, chaseableInvoiceIds }));
  }, [cases, invoices]);

  // Durable dismissals: every machine alert the operator read or cleared is
  // remembered in app_meta, so removing its row from history (the 200-item app
  // cap or the 500-row database retention) cannot bring it back as new. The
  // memory is pruned when the case is delivered/cancelled or the invoice is
  // paid/voided, so a later re-open can alert again.
  useEffect(() => {
    if (!isDatabaseReady()) return;
    const dismissed = dismissedAlertIdsRef.current!;
    let changed = collectDismissedFromNotifications(dismissed, notifications);
    const liveCaseIds = new Set(
      (cases || [])
        .filter((c) => c.status !== 'delivered' && c.status !== 'cancelled')
        .map((c) => c.id),
    );
    const chaseableInvoiceIds = new Set(
      (invoices || [])
        .filter((i) => invoiceBalanceDue(i) > 0 && i.status_v2 !== 'voided')
        .map((i) => i.id),
    );
    if (pruneResolvedDismissals(dismissed, { liveCaseIds, chaseableInvoiceIds })) changed = true;
    if (changed) saveDismissedAlertIds(dismissed);
  }, [notifications, cases, invoices]);

  // Fourth sweep: JARVIS WATCH RULES — "tell me when Mir Dental crosses 100k".
  // The rule is stored once by voice and read here on the same cadence as the
  // reminder sweeps; the alert id is rule + day, so a re-render cannot insert
  // the same alert twice.
  useEffect(() => {
    const rules = loadWatchRules();
    if (!rules.length) return;
    const fresh = watchRuleNotifications(
      rules,
      { labs: labs || [], invoices: invoices || [], cases: cases || [], qcInspections: qcInspections || [] },
      todayStr,
    );
    if (!fresh.length) return;
    setNotifications((prev) => prependUniqueNotifications(prev, fresh));
  }, [labs, invoices, cases, qcInspections, todayStr, notifConfigRev]);

  // Jarvis's pending memory belongs to one signed-in person: the approval queue
  // and the undo slot are module-level (voice shell + Settings both read them),
  // so a sign-out or a user switch must empty them — the next operator must not
  // find, or approve, the previous operator's unconfirmed change.
  const jarvisMemoryOwner = useRef<string | null>(null);
  useEffect(() => {
    const owner = user?.id ?? null;
    if (jarvisMemoryOwner.current === owner) return;
    jarvisMemoryOwner.current = owner;
    clearOperatorMemory();
  }, [user?.id]);

  // Agent workflow listener trigger simulation
  //
  // The payload is deliberately dropped rather than logged. Callers hand this a
  // whole record — a full case (patient_name, doctor, notes), a voucher, an
  // attachment — and the other 39 console calls in src/ only ever pass an Error
  // or a counter. This one leaked patient data on every CASE_CREATED, into a
  // sink with no user-facing way to clear it. The event name is the part worth
  // keeping: it is the whole diagnostic value of a stub whose only consumer was
  // this log line.
  // Deliberately NOT wrapped in useCallback: tests/lib/phiLogging.test.ts pins
  // this exact declaration shape to guard against patient data reaching the
  // console, and that guard is worth more than one stable handler identity.
  const triggerAgentWorkflow = (event: string, _payload: any) => {
    console.log(`[Agent Workflow Triggered] ${event}`);
  };

  // Document number generators (pure ledger domain)
  const generateCaseNumber = () => {
    /* Floor: live cases AND every retained invoice (a permanently deleted
       case's invoice keeps its number). Monotonic across mints, so two
       creations in one render window never collide either. */
    reserveCaseFloor([
      ...(cases || []).map((c) => c.case_number),
      ...(invoices || []).map((i) => i.case_number),
    ]);
    highestCaseIssued += 1;
    return `DS-${String(highestCaseIssued).padStart(4, '0')}`;
  };
  // Voided invoice numbers stay retired: the audit trail is the only place a
  // removed invoice's number still exists, and it must never be re-issued.
  const generateInvoiceNumber = () => {
    // The mirror is capped, so the full retired-number trail comes from SQLite.
    let retiredFromDb: string[] = [];
    try {
      if (isDatabaseReady()) retiredFromDb = auditRepo.voidedInvoiceRefs();
    } catch { /* mirror refs only */ }
    return nextInvoiceNumber(invoices || [], [
      ...auditEvents.filter((a) => a.action === 'INVOICE_VOIDED').map((a) => a.entity_ref),
      ...retiredFromDb,
    ]);
  };
  const generatePaymentNumber = () => nextPaymentNumber(invoices);
  const generateAdjustmentNumber = (type: 'credit_note' | 'debit_adjustment' | 'refund') =>
    nextAdjustmentNumber(accountAdjustments, type);

  // Derived collection of all individual payment transactions across all invoices
  const allPayments = useMemo(() => collectAllPayments(invoices), [invoices]);

  // Derived Financial Summary for specific Clinic / Lab.
  // Stable identity so callers can keep it in their own memo/callback deps;
  // it only changes when one of the four source collections changes.
  const getLabFinancialSummary = useCallback((labId: string): LabFinancialSummary =>
    buildLabFinancialSummary({ labId, invoices, advancePayments, accountAdjustments, labs }),
  [invoices, advancePayments, accountAdjustments, labs]);

  // Derived Comprehensive Double-Entry Ledger Engine (pure ledger domain).
  //
  // The engine is pure, so its output is memoized per filter scope instead of
  // recomputing the whole book on every call � and on any app-state change.
  // Callers ask with the same filter repeatedly (the screen recomputes the
  // book on every render today), so the full book is computed once per
  // input change and each lab's slice is computed once.
  const ledgerEntryCache = useMemo(() => {
    const cache = new Map<string, LedgerEntry[]>();
    return (filterLabId?: string): LedgerEntry[] => {
      const key = filterLabId || '__all__';
      if (!cache.has(key)) {
        cache.set(key, buildLedgerEntries({ invoices, advancePayments, accountAdjustments, labs, filterLabId }));
      }
      return cache.get(key) as LedgerEntry[];
    };
  }, [invoices, advancePayments, accountAdjustments, labs]);

  const getLedgerEntries = useCallback((filterLabId?: string): LedgerEntry[] =>
    ledgerEntryCache(filterLabId),
  [ledgerEntryCache]);

  // Cases CRUD
  const addCase = (caseData: Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>) => {
    if (user && !can(user, 'case:create')) throw new Error(deniedTooltip);
    const newId = genId('case');
    const caseNumber = generateCaseNumber();
    const nowStr = getNowStamp();

    const newCase: DentalCase = {
      ...caseData,
      id: newId,
      case_number: caseNumber,
      created_at: nowStr.split(' ')[0],
      updated_at: nowStr,
      history: [
        {
          id: genId('h'),
          case_id: newId,
          status: caseData.status,
          notes: 'Case registered',
          timestamp: nowStr,
          updated_by: user ? user.name : 'System'
        }
      ]
    };

    setCases((prev) => [newCase, ...prev]);

    // Create corresponding invoice automatically. The number is minted
    // through the reservation service (B2): render-state closures handed out
    // duplicate INV-n when two cases were created inside one render window,
    // and the sync aborted on the UNIQUE constraint. The floor is the live
    // state's max-scan output — byte-identical to the legacy generator —
    // raised monotonically so two mints can never collide.
    /* The posting day is the day the lab RECEIVED the job, not the day the row
       is keyed. Work received on 2 October and entered in November used to
       post to November everywhere — invoice, ledger, statement — because both
       invoice dates were stamped from the clock. A case with no received date
       (pre-migration-019 data) keeps the keying day. */
    const businessDay = businessDayFor(caseData.received_date, nowStr.split(' ')[0]);

    const newInvoice: Invoice = {
      id: genId('inv'),
      invoice_number: nextReservedInvoiceNumber(() => generateInvoiceNumber()),
      case_id: newId,
      case_number: caseNumber,
      lab_id: caseData.lab_id,
      lab_name: caseData.lab_name,
      case_type_name: caseData.case_type_name,
      // Stamp the product identity too. A name alone cannot tell a corrected
      // label from a genuinely different billing; the id can.
      case_type_id: caseData.case_type_id,
      doctor_name: caseData.doctor_name,
      patient_name: caseData.patient_name,
      amount: caseData.price,
      discount: caseData.discount,
      final_amount: caseData.final_price,
      amount_paid: 0,
      payment_status: 'unpaid',
      // Booked on the received day (above). Never the delivery date: that is a
      // FUTURE promise and pushed every new invoice days forward, so a case
      // created today was invisible in the default Today filter. The delivery
      // date remains the due date.
      issue_date: businessDay,
      due_date: caseData.delivery_date,
      // `created_at` is the invoice's BOOKING day for the reports that read it
      // directly (daily report, invoice order, print) — so it carries the same
      // day as `issue_date`, and the two can never disagree about the month.
      created_at: businessDay,
      payments: []
    };

    // Post the issuance journal (debit A/R / credit Revenue) and stamp it on
    // the invoice BEFORE the invoice enters state. The ledger is double-entry:
    // every invoice must carry its issuance journal or reports cannot
    // reconcile, and a state snapshot without the pairing loses it for a sync.
    const journal = buildInvoiceJournal(newInvoice, user ? user.name : 'System');
    newInvoice.journal_id = journal.id;
    setInvoices((prev) => [newInvoice, ...prev]);
    setJournalEntries((prev) => [journal, ...prev]);

    // Check if preferred lab should be logged or updated
    if (caseData.doctor_name) {
      const existingPref = (doctorPreferences || []).find((dp) => (dp?.doctor_name || '').toLowerCase() === (caseData.doctor_name || '').toLowerCase());
      if (!existingPref) {
        setDoctorPreferredLab(caseData.doctor_name, caseData.lab_id, caseData.lab_name);
      }
    }

    triggerAgentWorkflow('CASE_CREATED', { case_id: newId, case_number: caseNumber, caseData });
    return newCase;
  };

  const updateCase = (
    id: string,
    updates: Partial<DentalCase>,
    note?: string,
    /* Internal: the QC recorder has already computed the post-inspection state;
       reading the stale `qcInspections` closure would reject its own pass. */
    options?: { qcState?: QcCaseState }
  ) => {
    if (user && !can(user, 'case:edit')) throw new Error(deniedTooltip);

    /* The status/priority columns carry CHECK constraints. Reject values the
       schema cannot store HERE, at the domain boundary: one bad LLM argument
       would otherwise abort the whole sync transaction and lose every unsaved
       change on reload. */
    const sanitized = sanitizeCaseUpdates(updates);
    if (sanitized.rejected.length > 0) {
      const detail = sanitized.rejected.map((r) => `${r.field} "${String(r.value)}"`).join(', ');
      showToast(`Ignored invalid case ${detail}`, 'error');
      setAuditEvents((prev) => [
        {
          id: genId('aud'),
          timestamp: getNowStamp(),
          actor: user ? user.name : 'System',
          action: 'CASE_FIELD_REJECTED',
          entity_type: 'case',
          entity_id: id,
          entity_ref: '',
          notes: `Rejected invalid value(s): ${detail}`,
        },
        ...prev,
      ]);
    }
    updates = sanitized.updates;

    /* One workflow rule for every manual status move: terminal states only
       leave with a reason, ready/delivered need a passing inspection, and
       skips are refused. The kanban, the stepper and the voice tools all end
       here, so the rule cannot be bypassed by using another surface. */
    if (updates.status !== undefined) {
      const live = cases.find((c) => c.id === id);
      const decision = nextCaseStatus(
        live?.status ?? 'draft',
        updates.status,
        options?.qcState ?? deriveQcCaseState(qcInspections, id),
        { reopenReason: note },
      );
      if (!decision.allowed) {
        showToast(decision.reason || 'That status change is not allowed.', 'error');
        setAuditEvents((prev) => [
          {
            id: genId('aud'),
            timestamp: getNowStamp(),
            actor: user ? user.name : 'System',
            action: 'CASE_STATUS_REJECTED',
            entity_type: 'case',
            entity_id: id,
            entity_ref: live?.case_number || '',
            notes: `${live?.status ?? '?'} -> ${updates.status}: ${decision.reason || 'rejected'}`,
          },
          ...prev,
        ]);
        const { status: _rejected, ...rest } = updates;
        updates = rest;
      }
    }

    /* A re-price is not a correction of money already received. An invoice
       with receipts or credit notes behind it can never be pushed below their
       total: the ledger would post a smaller charge against a larger receipt,
       and the difference would read as an unexplained clinic credit. Refuse
       ONLY the price fields (the rest of the edit still saves) and say why. */
    const touchesPrice =
      updates.price !== undefined || updates.discount !== undefined || updates.final_price !== undefined;
    if (touchesPrice) {
      const settledInvoice = invoices.find((inv) => {
        if (inv.case_id !== id) return false;
        const newAmount = updates.price ?? inv.amount;
        const newDiscount = updates.discount ?? inv.discount;
        const newFinal = Math.max(0, updates.final_price ?? (newAmount - newDiscount));
        return roundMoney(newFinal) < roundMoney((inv.amount_paid || 0) + (inv.credit_notes_total || 0));
      });
      if (settledInvoice) {
        const settled = roundMoney((settledInvoice.amount_paid || 0) + (settledInvoice.credit_notes_total || 0));
        const requestedFinal = Math.max(0, updates.final_price ?? ((updates.price ?? settledInvoice.amount) - (updates.discount ?? settledInvoice.discount)));
        showToast(
          `Cannot re-price below PKR ${settled.toLocaleString()} already settled on ${settledInvoice.invoice_number}. Refund or move the excess to advance first.`,
          'error',
        );
        setAuditEvents((prev) => [
          {
            id: genId('aud'),
            timestamp: getNowStamp(),
            actor: user ? user.name : 'System',
            action: 'CASE_REPRICE_REJECTED',
            entity_type: 'invoice',
            entity_id: settledInvoice.id,
            entity_ref: settledInvoice.invoice_number,
            old_state: { final_amount: settledInvoice.final_amount },
            new_state: { final_amount: requestedFinal },
            notes: `Refused to re-price ${settledInvoice.invoice_number} below settled PKR ${settled.toLocaleString()} (requested final PKR ${requestedFinal.toLocaleString()}).`,
          },
          ...prev,
        ]);
        const { price: _price, discount: _discount, final_price: _final, ...rest } = updates;
        updates = rest;
      }
    }

    /* Moving a case to another clinic moves money between clinics. The invoice,
       every nested receipt slice and each slice's receipt journal carry their
       OWN copy of the clinic, and commission/statements attribute collected
       money by the slice's copy - not the invoice's. A journal can only name
       one clinic, so a receipt shared with an invoice outside the move is
       refused instead of being silently re-attributed to the wrong clinic. */
    let movingInvoiceIds = new Set<string>();
    if (updates.lab_id !== undefined) {
      movingInvoiceIds = new Set(
        invoices.filter((inv) => inv.case_id === id && inv.lab_id !== updates.lab_id).map((inv) => inv.id),
      );
      const sharedReceipt = invoices.some(
        (inv) => movingInvoiceIds.has(inv.id) &&
          (inv.payments || []).some((p) => p.journal_id &&
            invoices.some((other) => !movingInvoiceIds.has(other.id) &&
              (other.payments || []).some((op) => op.journal_id === p.journal_id))),
      );
      if (sharedReceipt) {
        showToast("Cannot move this case: one of its receipts also pays another clinic's invoice. Split the receipt first.", 'error');
        const { lab_id: _labId, lab_name: _labName, ...rest } = updates;
        updates = rest;
        movingInvoiceIds = new Set();
      }
    }

    const nowStr = getNowStamp();

    /* Everything the updater needs is computed HERE, from the committed
       state, and every side effect runs once AFTER it. React may invoke an
       updater more than once for the same dispatch (StrictMode does it on
       purpose; concurrent rendering can replay it), so a notification or
       workflow trigger inside it fires twice - and the second notification
       cannot be deduped because the id is minted inside the replay. */
    const targetCase = cases.find((c) => c.id === id);
    const statusChanged = !!targetCase && updates.status !== undefined && updates.status !== targetCase.status;
    const historyEntry = statusChanged
      ? {
          id: genId('h'),
          case_id: id,
          status: updates.status!,
          notes: note || `Status changed from ${targetCase!.status} to ${updates.status}`,
          timestamp: nowStr,
          updated_by: user ? user.name : 'System'
        }
      : null;

    setCases((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        return {
          ...c,
          ...updates,
          updated_at: nowStr,
          history: historyEntry ? [...c.history, historyEntry] : [...c.history]
        };
      })
    );

    if (statusChanged && (updates.status === 'ready' || updates.status === 'delivered')) {
      pushNotifications(buildStatusChangeNotification({ id: genId('notif'), case: targetCase!, status: updates.status!, at: nowStr }));
    }
    if (targetCase) {
      triggerAgentWorkflow('CASE_UPDATED', { case_id: id, updates });
    }

    /* The invoice carries a COPY of the case's procedure so the billing
       document can be read without the case. That copy was written once at
       invoice creation and never followed a corrected case, so a case saved as
       Zirconia kept its invoice — and its General Ledger row — naming Acrylic
       Denture, and the ledger then flagged the row against the case beside it.

       Only a SNAPSHOT is corrected. An invoice that names a different product
       identity (case_type_id set to another type) was deliberately billed for
       it — it was not copied from this case — so it is left alone and keeps
       raising the ledger's "Check procedure" warning. The money is untouched
       either way. */
    if (updates.case_type_name !== undefined || updates.case_type_id !== undefined) {
      const previousCase = cases.find((c) => c.id === id);
      const synced = invoicesCopiedFromCase(invoices, id, previousCase?.case_type_id);
      if (synced.length > 0) {
        const syncedIds = new Set(synced.map((inv) => inv.id));
        setInvoices((prev) =>
          prev.map((inv) =>
            syncedIds.has(inv.id)
              ? {
                  ...inv,
                  case_type_name: updates.case_type_name ?? inv.case_type_name,
                  case_type_id: updates.case_type_id ?? inv.case_type_id,
                }
              : inv,
          )
        );
        // The journal caption names the product too; keep it in step with the
        // invoice it describes or the audit trail contradicts the document.
        const captionById = new Map<string, string>();
        for (const inv of synced) {
          captionById.set(
            inv.id,
            invoiceJournalDescription({
              invoice_number: inv.invoice_number,
              case_number: inv.case_number,
              case_type_name: updates.case_type_name ?? inv.case_type_name,
            }),
          );
        }
        setJournalEntries((prev) =>
          prev.map((j) =>
            j.event_type === 'invoice_issued' && j.reference_id && captionById.has(j.reference_id)
              ? { ...j, description: captionById.get(j.reference_id)! }
              : j,
          )
        );
      }
    }

    // Sync invoice if price, the owning clinic or the received day changed: an
    // invoice left on a stale lab_id trips the labs FK and aborts the whole
    // sync once that clinic is deleted, and an invoice left on the old received
    // day keeps posting to the wrong month after the date is corrected.
    if (updates.price !== undefined || updates.discount !== undefined || updates.final_price !== undefined
      || updates.lab_id !== undefined || updates.lab_name !== undefined || updates.delivery_date !== undefined
      || updates.received_date !== undefined) {
      // Repricing re-posts the books (audit F11): the old issuance journal is
      // REPLACED by a fresh one for the new amounts, so the ledger never drifts
      // from the invoice. It used to leave a compensating "reversal" journal
      // behind instead, but the ledger never read those and the pair outlived
      // the invoice it described. Replacing is the same accounting outcome with
      // no orphan to go stale.
      const actor = user ? user.name : 'System';
      const repriceJournals: JournalEntry[] = [];
      const staleJournalIds = new Set<string>();
      /* Receipt journals touched by a clinic move, and the clinic each must
         name afterwards. Re-stamped rather than rebuilt: the journal's lines
         are clinic-agnostic and rebuilding it would mint a new id while the
         payment rows still point at the old one. */
      const receiptJournalStamps = new Map<string, { lab_id: string; lab_name: string }>();
      /* The re-stamps are computed HERE, from the committed state, never by
         mutating a map inside the updater below: updaters must be pure, and
         which hook's queue runs first is not something to depend on. */
      const clinicMoveByInvoice = new Map<string, { lab_id: string; lab_name: string; payments: PaymentRecord[] }>();
      for (const inv of invoices) {
        if (!movingInvoiceIds.has(inv.id)) continue;
        const nextLabId = updates.lab_id ?? inv.lab_id;
        const nextLabName = labs.find((l) => l.id === nextLabId)?.name ?? updates.lab_name ?? inv.lab_name;
        const payments = (inv.payments || []).map((p) => {
          if (p.journal_id) receiptJournalStamps.set(p.journal_id, { lab_id: nextLabId, lab_name: nextLabName });
          return { ...p, lab_id: nextLabId, lab_name: nextLabName };
        });
        clinicMoveByInvoice.set(inv.id, { lab_id: nextLabId, lab_name: nextLabName, payments });
      }
      /* Index the issuance journals ONCE before the updater. `find` inside the
         map made one edit scan every journal for every invoice (O(invoices ×
         journals)); the map keeps the same first-match-in-array-order answer
         in O(journals) + O(1) per invoice. */
      const issuanceJournalByInvoice = new Map<string, JournalEntry>();
      for (const j of journalEntries) {
        if (j.reference_type === 'invoice' && j.reference_id && !issuanceJournalByInvoice.has(j.reference_id)) {
          issuanceJournalByInvoice.set(j.reference_id, j);
        }
      }
      setInvoices((prev) =>
        prev.map((inv) => {
          if (inv.case_id !== id) return inv;
          const newAmount = updates.price ?? inv.amount;
          const newDiscount = updates.discount ?? inv.discount;
          // Clamp at zero: a discount larger than the price used to produce a
          // negative final_amount and the CHECK (final_amount >= 0) constraint
          // failed the whole SQLite sync.
          const newFinal = Math.max(0, updates.final_price ?? (newAmount - newDiscount));
          /* Derive the status from BOTH money sources. Reading only
             `amount_paid` flipped a credit-settled invoice to 'unpaid' on the
             next case edit while `status_v2` kept saying paid. */
          const paid = inv.amount_paid || 0;
          const credits = inv.credit_notes_total || 0;
          const nextStatusV2 = inv.status_v2 === 'voided'
            ? inv.status_v2
            : deriveInvoiceStatus(newFinal, paid, inv.due_date, credits);
          const settled = paid >= newFinal - credits;
          const newStatus = settled ? 'paid' : (paid > 0 || credits > 0 ? 'partial' : 'unpaid');
          /* Correcting a case's received date moves its posting with it, or the
             invoice would stay in the month the row was originally keyed into
             while the case says otherwise. Only a REAL correction moves it:
             the edit form used to send its seeded date on every save, which
             dragged pre-migration invoices into the current month. Clearing
             the received date leaves the invoice where it is. */
          const requestedDay = updates.received_date !== undefined
            ? businessDayFor(updates.received_date, '')
            : '';
          const currentDay = (inv.issue_date || inv.created_at || '').slice(0, 10);
          const reissuedDay = requestedDay && requestedDay !== currentDay ? requestedDay : '';
          /* A clinic move must carry the nested receipt slices and the journal
             each one posted to, or the new clinic's invoice shows the paid
             amount while commission, statements and the printed receipt still
             name the old clinic. */
          const clinicMove = clinicMoveByInvoice.get(inv.id);
          const nextLabId = clinicMove?.lab_id ?? updates.lab_id ?? inv.lab_id;
          const nextLabName = clinicMove?.lab_name ?? updates.lab_name ?? inv.lab_name;
          const nextPayments = clinicMove?.payments ?? inv.payments;
          const reissued: Invoice = {
            ...inv,
            amount: newAmount,
            discount: newDiscount,
            final_amount: newFinal,
            payment_status: newStatus,
            status_v2: nextStatusV2,
            payments: nextPayments,
            lab_id: nextLabId,
            lab_name: nextLabName,
            issue_date: reissuedDay || inv.issue_date,
            created_at: reissuedDay || inv.created_at,
            due_date: updates.delivery_date ?? inv.due_date
          };
          const priorJournal = issuanceJournalByInvoice.get(inv.id);
          if (priorJournal) {
            staleJournalIds.add(priorJournal.id);
          }
          const newIssuance = buildInvoiceJournal(reissued, actor);
          reissued.journal_id = newIssuance.id;
          repriceJournals.push(newIssuance);
          return reissued;
        })
      );
      if (staleJournalIds.size > 0 || repriceJournals.length > 0) {
        setJournalEntries((prev) => [
          ...repriceJournals,
          ...prev.filter((j) => !staleJournalIds.has(j.id)),
        ]);
      }
      if (receiptJournalStamps.size > 0) {
        setJournalEntries((prev) =>
          prev.map((j) => {
            const stamp = receiptJournalStamps.get(j.id);
            return stamp ? { ...j, lab_id: stamp.lab_id, lab_name: stamp.lab_name } : j;
          }),
        );
      }
    }
  };

  /* ─── Quality control (QC) ────────────────────────────────────────────────
     Single command surface: append an inspection (or a correction of one) and
     let the derived state drive the case. Nothing in this stream is mutated;
     a mistake is amended by appending a correction that supersedes it. */
  const getQcState = useCallback((caseId: string): QcCaseState => deriveQcCaseState(qcInspections, caseId), [qcInspections]);

  const getQcMetrics = useCallback((): QcMetrics => computeQcMetrics(qcInspections, cases), [qcInspections, cases]);

  const recordQcCase = (command: QcCommand): QcReceipt => {
    const nowStr = getNowStamp();
    const actor = user ? user.name : 'System';

    const corrected = command.action === 'correct'
      ? qcInspections.find((q) => q.id === command.id)
      : undefined;
    const caseId = command.action === 'record' ? command.case_id : corrected?.case_id ?? '';

    /* Authorization is the first write decision. A QC row is append-only -
       it can never be edited or deleted - so a role that may not edit the
       case must never mint one, whichever surface called this. */
    if (user && !can(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return { case_state: deriveQcCaseState(qcInspections, caseId), notified: false };
    }

    const targetCase = cases.find((c) => c.id === caseId);

    if (!targetCase) {
      showToast('Case not found — the QC result was not recorded', 'error');
      return { case_state: deriveQcCaseState(qcInspections, caseId), notified: false };
    }

    const kind = command.action === 'correct' ? 'correction' : 'inspection';
    const inspectionNo = command.action === 'correct'
      ? corrected?.inspection_no ?? 1
      : nextInspectionNo(qcInspections, caseId);
    const checklist = command.action === 'record' ? command.checklist : undefined;

    const event: QcInspection = {
      id: genId('qc'),
      case_id: caseId,
      case_number: targetCase.case_number,
      inspection_no: inspectionNo,
      kind,
      result: command.result,
      reason_code: command.result === 'fail' ? command.reason_code ?? 'other' : null,
      reason_text: command.reason_text ?? null,
      checklist: checklist && checklist.length ? JSON.stringify(checklist) : null,
      inspector: command.inspector || actor,
      notes: command.notes ?? null,
      supersedes_id: command.action === 'correct' ? command.id : null,
      dedupe_key: qcDedupeKey(caseId, inspectionNo, command.result, kind),
      created_at: nowStr,
    };

    const nextEvents = [...qcInspections, event];
    const status = statusAfterQc(command.result, targetCase.status);
    const nextState = deriveQcCaseState(nextEvents, caseId);

    /* Status first, row second: the row is immutable once written, so the
       status decision and the append must land together. updateCase cannot
       fail for authority here - that was checked above - and its UNIQUE
       dedupe_key is the idempotency guard for the append itself. */
    updateCase(
      caseId,
      { status },
      command.result === 'pass'
        ? `QC inspection #${inspectionNo} passed`
        : `QC inspection #${inspectionNo} failed — ${qcReasonLabel(event.reason_code)}`,
      { qcState: nextState },
    );

    try {
      if (isDatabaseReady()) qcInspectionsRepo.insert(event);
    } catch (e: any) {
      const duplicate = String(e?.message || '').toLowerCase().includes('unique');
      /* Undo the status write by restoring the snapshot. A reverse transition
         (ready -> qc) would be refused by the workflow rule and would leave a
         history entry for an inspection that was never recorded. */
      setCases((prev) => prev.map((c) => (c.id === caseId ? targetCase : c)));
      showToast(duplicate ? 'This QC result was already recorded' : 'Could not save the QC inspection', 'error');
      return { case_state: deriveQcCaseState(qcInspections, caseId), notified: false };
    }

    setQcInspections(nextEvents);

    let notified = false;
    if (command.result === 'fail') {
      pushNotifications(
        buildQcFailedNotification({ id: genId('notif'), case: targetCase, inspectionNo, reasonLabel: qcReasonLabel(event.reason_code), at: nowStr }),
      );
      notified = true;
    }

    showToast(
      command.result === 'pass'
        ? `QC passed — ${targetCase.case_number} is ready`
        : `QC failed — ${targetCase.case_number} returned for rework`,
      command.result === 'pass' ? 'success' : 'warning'
    );

    return {
      inspection: event,
      case_state: deriveQcCaseState(nextEvents, caseId),
      status_after: status,
      notified,
    };
  };

  const deleteCase = (id: string, authority?: SystemAuthority) => {
    /* Deleting a case also removes its invoice and that invoice's journal.
       The modal hides the button, but the service is the enforcement: a
       read-only role must not reach this through any caller - and a missing
       user is a denial, not a bypass (see SystemAuthority). */
    if (!hasAuthority(user, 'case:delete', authority)) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const target = cases.find((c) => c.id === id);

    // Money integrity: linked invoices must never vanish silently. Refuse while
    // any of them carries a payment (the same gate deleteInvoice enforces).
    // The message points at the only way out that exists — deleting the voucher.
    const linkedInvoices = invoices.filter((inv) => inv.case_id === id);

    /* Voiding an invoice is `invoice:void` authority, exactly as it is in
       deleteInvoice. `case:delete` alone must never reach money records: a
       custom role can hold it without the billing authority. */
    if (linkedInvoices.length > 0 && !hasPostAuthority(user, 'invoice:void', authority)) {
      showToast(
        `Cannot delete ${target ? target.case_number : 'case'}: invoice ${linkedInvoices[0].invoice_number} must be voided first. Void Invoice authority is required.`,
        'error'
      );
      return;
    }

    const paidInvoices = linkedInvoices.filter((inv) => (inv.payments || []).length > 0);
    if (paidInvoices.length > 0) {
      showToast(
        `Cannot delete ${target ? target.case_number : 'case'}: invoice ${paidInvoices[0].invoice_number} has a recorded payment. Delete the voucher from Billing first.`,
        'error'
      );
      return;
    }

    /* Applied credit notes are clinic money the invoice carries. Deleting the
       invoice would leave the note posted in the ledger but unapplied forever
       (or, for a legacy note, spendable twice). */
    const creditedInvoices = linkedInvoices.filter(
      (inv) =>
        (inv.credit_notes_total || 0) > 0 ||
        accountAdjustments.some((a) => (a.allocations || []).some((alloc) => alloc.invoice_id === inv.id)),
    );
    if (creditedInvoices.length > 0) {
      const credit = creditedInvoices[0];
      showToast(
        `Cannot delete ${target ? target.case_number : 'case'}: invoice ${credit.invoice_number} carries PKR ${(credit.credit_notes_total || 0).toLocaleString()} of applied credit. Reverse or reassign the credit note first.`,
        'error'
      );
      return;
    }

    const actor = user ? user.name : 'System';
    const voidAudits: AuditEvent[] = [];
    // The invoices go with the case, so their journals go too. This used to
    // WRITE a compensating reversal journal and leave the original in place —
    // and because the ledger never read either, the pair survived the invoice
    // they described and was re-written on every save. Removing the row it
    // belongs to is what actually retires the posting.
    const doomedJournalIds = new Set<string>();
    linkedInvoices.forEach((inv) => {
      const origJournal = journalEntries.find((j) => j.reference_type === 'invoice' && j.reference_id === inv.id);
      if (origJournal) doomedJournalIds.add(origJournal.id);
      voidAudits.push({
        id: `aud-${Date.now()}-${inv.id}`,
        timestamp: getNowStamp(),
        actor,
        action: 'INVOICE_VOIDED',
        entity_type: 'Invoice',
        entity_id: inv.id,
        entity_ref: inv.invoice_number,
        notes: `Voided with case ${target ? target.case_number : id} (PKR ${inv.final_amount.toLocaleString()}) — no payments recorded.`
      });
    });
    if (doomedJournalIds.size > 0) {
      setJournalEntries((prev) => prev.filter((j) => !doomedJournalIds.has(j.id)));
    }
    if (voidAudits.length > 0) setAuditEvents((prev) => [...voidAudits, ...prev]);

    setCases((prev) => prev.filter((c) => c.id !== id));
    setInvoices((prev) => prev.filter((inv) => inv.case_id !== id));
    setNotifications((prev) => prev.filter((n) => n.case_id !== id));
    // QC rows cascade in SQLite (case FK): drop them here too or the rebuild
    // re-inserts orphans and the FK aborts the whole sync.
    setQcInspections((prev) => prev.filter((q) => q.case_id !== id));
    // State hygiene (audit C9): the case is gone, so its notes/attachments
    // maps must not keep orphan entries either.
    setCaseNotes((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    setCaseAttachments((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    if (target) {
      triggerAgentWorkflow('CASE_DELETED', { case_id: id, case_number: target.case_number });
      showToast(`Case ${target.case_number} deleted — linked invoice journals reversed.`, 'success');
    }
  };

  /* Archive lifecycle: the case row is kept (history + invoices stay intact),
     only `archived_at` flips. The sync engine rewrites SQLite from state, so
     setting the timestamp here is the whole persistence story. */
  const archiveCase = useCallback((id: string) => {
    /* Archiving is a case write: a read-only role must not reach it through
       any caller (the button is the second layer, not the enforcement). */
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const target = cases.find((c) => c.id === id);
    const stamp = getNowStamp();
    setCases((prev) => prev.map((c) => (c.id === id ? { ...c, archived_at: stamp, updated_at: stamp } : c)));
    if (target) {
      showToast(`Case ${target.case_number} moved to archive`, 'success');
    }
  }, [cases, setCases, showToast, user]);

  const restoreCase = useCallback((id: string) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const target = cases.find((c) => c.id === id);
    const stamp = getNowStamp();
    setCases((prev) => prev.map((c) => (c.id === id ? { ...c, archived_at: null, updated_at: stamp } : c)));
    if (target) {
      showToast(`Case ${target.case_number} restored to the workstation`, 'success');
    }
  }, [cases, setCases, showToast, user]);

  const deleteCasePermanently = useCallback((id: string) => {
    const target = cases.find((c) => c.id === id);
    if (user && !can(user, 'case:delete')) throw new Error(deniedTooltip);

    /* The row is about to disappear - notes, attachments and QC go with it -
       so the trail is written BEFORE the delete, while the facts still exist.
       A permanent delete is the one case action that cannot be undone; without
       this row the only record that the case ever existed is the row being
       removed. (BILL-20) */
    if (target) {
      const notes = (caseNotes[id] || []).length;
      const attachments = (caseAttachments[id] || []).length;
      const qc = qcInspections.filter((q) => q.case_id === id).length;
      setAuditEvents((prev) => [{
        id: genId('aud'),
        timestamp: getNowStamp(),
        actor: user ? user.name : 'System',
        action: 'CASE_PERMANENTLY_DELETED',
        entity_type: 'case',
        entity_id: id,
        entity_ref: target.case_number,
        old_state: {
          case_number: target.case_number,
          patient_name: target.patient_name,
          lab_id: target.lab_id,
          lab_name: target.lab_name,
          status: target.status,
          final_price: target.final_price,
          archived_at: target.archived_at ?? null,
        },
        notes: `Permanently deleted case ${target.case_number} (${notes} note(s), ${attachments} attachment(s), ${qc} QC row(s)). Retained invoices are untouched.`,
      }, ...prev]);
    }

    setCases((prev) => prev.filter((c) => c.id !== id));
    setNotifications((prev) => prev.filter((n) => n.case_id !== id));
    setQcInspections((prev) => prev.filter((q) => q.case_id !== id));
    setCaseNotes((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    setCaseAttachments((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    if (isDatabaseReady()) {
      try { casesRepo.deleteCascade(id); } catch { /* sync pass will reconcile */ }
    }
    if (target) {
      showToast(`Case ${target.case_number} permanently deleted`, 'success');
    }
  }, [cases, caseNotes, caseAttachments, qcInspections, user, genId, setCases, setNotifications, setQcInspections, setCaseNotes, setCaseAttachments, setAuditEvents, showToast]);

  const addCaseNote = useCallback((caseId: string, noteText: string, author: string) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const nowStr = getNowStamp();
    const newNote: CaseNote = {
      id: genId('note'),
      case_id: caseId,
      note_text: noteText,
      author: author || (user ? user.name : 'Staff'),
      created_at: nowStr
    };
    setCaseNotes((prev) => ({
      ...prev,
      [caseId]: [newNote, ...(prev[caseId] || [])]
    }));
    triggerAgentWorkflow('CASE_NOTE_ADDED', { case_id: caseId, note: newNote });
  }, [genId, triggerAgentWorkflow, user, setCaseNotes, showToast]);

  const editCaseNote = useCallback((caseId: string, noteId: string, noteText: string) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const nowStr = getNowStamp();
    setCaseNotes((prev) => ({
      ...prev,
      [caseId]: (prev[caseId] || []).map((n) => (n.id === noteId ? { ...n, note_text: noteText, updated_at: nowStr } : n))
    }));
  }, [setCaseNotes, showToast, user]);

  const deleteCaseNote = useCallback((caseId: string, noteId: string) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const targetCase = cases.find((c) => c.id === caseId);
    const removed = (caseNotes[caseId] || []).find((n) => n.id === noteId);
    setCaseNotes((prev) => ({
      ...prev,
      [caseId]: (prev[caseId] || []).filter((n) => n.id !== noteId)
    }));
    /* The removed note is clinical data that no longer exists anywhere: the
       audit row is the only trace of what it said and who wrote it. */
    if (removed) {
      const text = removed.note_text || '';
      const excerpt = text.length > 80 ? `${text.slice(0, 80)}…` : text;
      setAuditEvents((prev) => [{
        id: genId('aud'),
        timestamp: getNowStamp(),
        actor: user ? user.name : 'System',
        action: 'CASE_NOTE_DELETED',
        entity_type: 'case',
        entity_id: caseId,
        entity_ref: targetCase?.case_number || caseId,
        old_state: { note_id: removed.id, note_text: text, author: removed.author, created_at: removed.created_at },
        notes: `Deleted note by ${removed.author}: "${excerpt}"`,
      }, ...prev]);
    }
  }, [cases, caseNotes, genId, setAuditEvents, setCaseNotes, showToast, user]);

  const addCaseAttachment = useCallback((caseId: string, fileData: Omit<CaseAttachment, 'id' | 'case_id' | 'uploaded_at'>) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const nowStr = getNowStamp();
    const newAtt: CaseAttachment = {
      ...fileData,
      id: `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      case_id: caseId,
      uploaded_at: nowStr
    };
    setCaseAttachments((prev) => {
      const currentMap = prev || {};
      const listForCase = currentMap[caseId] || [];
      return {
        ...currentMap,
        [caseId]: [newAtt, ...listForCase]
      };
    });
    triggerAgentWorkflow('ATTACHMENT_UPLOADED', { case_id: caseId, attachment: newAtt });
    /* Put the file bytes in the blob store in the background, then upgrade
       the mirror item with its blob hash so SQLite keeps only metadata and
       the reference. If the store is unavailable the attachment stays inline
       (the sync layer writes its data URL) - an upload is never lost. */
    const parsed = fileData.file_url ? parseDataUrl(fileData.file_url) : null;
    if (parsed && isDatabaseReady()) {
      const id = newAtt.id;
      void putAttachmentBlob(parsed.bytes, attachmentSealDek())
        .then((hash) => {
          setCaseAttachments((prev) => {
            const list = prev?.[caseId];
            if (!list || !list.some((a) => a.id === id)) return prev;
            return {
              ...prev,
              [caseId]: list.map((a) =>
                a.id === id ? { ...a, blob_ref: hash, checksum: hash, size_bytes: parsed.bytes.length } : a,
              ),
            };
          });
        })
        .catch((e) => {
          // eslint-disable-next-line no-console
          console.warn('[attachments] blob store unavailable; keeping inline data:', e);
        });
    }
  }, [triggerAgentWorkflow, setCaseAttachments, showToast, user]);

  const deleteCaseAttachment = useCallback((caseId: string, attachmentId: string) => {
    if (!hasAuthority(user, 'case:edit')) {
      showToast(deniedTooltip, 'error');
      return;
    }
    const targetCase = cases.find((c) => c.id === caseId);
    const removed = (caseAttachments[caseId] || []).find((a) => a.id === attachmentId);
    setCaseAttachments((prev) => {
      const currentMap = prev || {};
      const listForCase = currentMap[caseId] || [];
      return {
        ...currentMap,
        [caseId]: listForCase.filter((a) => a.id !== attachmentId)
      };
    });
    /* Same rule as a note: name the file that was removed, or the deletion is
       invisible in the audit trail. */
    if (removed) {
      const size = removed.file_size ? `, ${removed.file_size}` : '';
      setAuditEvents((prev) => [{
        id: genId('aud'),
        timestamp: getNowStamp(),
        actor: user ? user.name : 'System',
        action: 'CASE_ATTACHMENT_DELETED',
        entity_type: 'case',
        entity_id: caseId,
        entity_ref: targetCase?.case_number || caseId,
        old_state: {
          attachment_id: removed.id,
          filename: removed.filename,
          file_type: removed.file_type,
          file_size: removed.file_size,
          uploaded_at: removed.uploaded_at,
        },
        notes: `Deleted attachment ${removed.filename} (${removed.file_type}${size})`,
      }, ...prev]);
    }
  }, [caseAttachments, cases, genId, setAuditEvents, setCaseAttachments, showToast, user]);

  // Templates CRUD
  const saveAsTemplate = useCallback((templateName: string, caseData: DentalCase, description?: string) => {
    const newTmpl: CaseTemplate = {
      id: `tmpl-${Date.now()}`,
      template_name: templateName,
      case_type_id: caseData.case_type_id,
      case_type_name: caseData.case_type_name,
      description,
      selected_teeth: caseData.selected_teeth,
      shade: caseData.shade,
      instructions: caseData.instructions,
      default_priority: caseData.priority,
      created_at: getTodayStr()
    };
    setTemplates((prev) => [newTmpl, ...prev]);
  }, [setTemplates]);

  const deleteTemplate = useCallback((templateId: string) => {
    setTemplates((prev) => prev.filter((t) => t.id !== templateId));
  }, [setTemplates]);

  // Labs CRUD
  const addLab = useCallback((labData: Omit<DentalLab, 'id' | 'created_at' | 'rating' | 'reviews_count' | 'opening_balance' | 'opening_balance_type'> & { opening_balance?: number; opening_balance_type?: 'debit' | 'credit' }) => {
    if (user && !can(user, 'clinic:create')) throw new Error(deniedTooltip);
    const newLab: DentalLab = {
      ...labData,
      id: `lab-${Date.now()}`,
      rating: 5.0,
      reviews_count: 0,
      created_at: getTodayStr(),
      // A clinic without an explicit opening balance starts at zero. Making the
      // field optional here (while required on the type) keeps the demo fixtures
      // and any other caller that predates the feature from failing to compile.
      opening_balance: (labData as Partial<DentalLab>).opening_balance ?? 0,
      opening_balance_type: (labData as Partial<DentalLab>).opening_balance_type ?? 'debit'
    };
    setLabs((prev) => [newLab, ...prev]);
    return newLab;
  }, [user, setLabs]);

  const updateLab = useCallback((id: string, updates: Partial<DentalLab>) => {
    if (user && !can(user, 'clinic:edit')) throw new Error(deniedTooltip);

    const safe: Partial<DentalLab> = {};
    for (const field of LAB_UPDATABLE_FIELDS) {
      if (updates[field] !== undefined) {
        (safe as Record<string, unknown>)[field] = updates[field];
      }
    }

    if (safe.opening_balance !== undefined) {
      const amount = Number(safe.opening_balance);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error('Opening balance must be a non-negative amount.');
      }
      safe.opening_balance = amount;
    }

    setLabs((prev) => prev.map((l) => {
      if (l.id !== id) return l;
      const next = { ...l, ...safe };
      // A balance edit without an explicit side keeps the clinic's current one.
      if (safe.opening_balance !== undefined && safe.opening_balance_type === undefined) {
        next.opening_balance_type = l.opening_balance_type ?? 'debit';
      }
      return next;
    }));
  }, [user, setLabs]);

  /** The collections the cascade reads, gathered once per call. */
  const labDeletionCollections = useCallback(() => ({
    labs, cases, invoices, advancePayments, accountAdjustments, journalEntries,
    labContacts, labAddresses, pricingOverrides, labReviews, doctorPreferences,
    qcInspections, caseNotes, caseAttachments, notifications, savedVouchers,
    reconciliationItems,
  }), [
    labs, cases, invoices, advancePayments, accountAdjustments, journalEntries,
    labContacts, labAddresses, pricingOverrides, labReviews, doctorPreferences,
    qcInspections, caseNotes, caseAttachments, notifications, savedVouchers,
    reconciliationItems,
  ]);

  /**
   * Reads the same collections the cascade will read, so the warning the operator
   * sees cannot drift from what actually happens.
   *
   * Memoized: it is a SELECTOR (called during render by the delete dialog), so
   * its identity may only change when the collections it reads change - a
   * fresh closure per render would churn the data slice on every toast.
   */
  const labDeletionImpact = useCallback((id: string): LabDeletionImpact =>
    buildLabDeletionImpact(labDeletionCollections(), id),
  [labDeletionCollections]);

/**
 * Hard delete with a full cascade.
 *
 * This used to REFUSE whenever a case, invoice or transaction still pointed at
 * the clinic, which made the delete button useless in practice: every real
 * clinic has history, so it was almost never deletable. The operator asked for
 * the opposite — delete the clinic and let its case jobs and invoices go with it
 * — with the destruction itemised first (see `labDeletionImpact`).
 *
 * The cascade itself lives in `services/labDeletion` as a pure function. That is
 * not an aesthetic choice: `syncCore.syncNow` wipes and re-inserts every table
 * from React state on each save, so a row left behind in state simply comes
 * back. Missing one collection means the data is resurrected, or the rebuild
 * aborts on a foreign key — so the logic has to be exhaustively testable, and
 * it cannot be, spread across a dozen `useState` setters.
 */
const deleteLab = (id: string, authority?: SystemAuthority) => {
  if (!hasAuthority(user, 'clinic:edit', authority)) throw new Error(deniedTooltip);
  const before = labDeletionCollections();
  const lab = before.labs.find((l) => l.id === id);
  if (!lab) return;

  const impact = buildLabDeletionImpact(before, id);
  const actor = user ? user.name : 'System';
  const after = applyLabDeletion(before, id);

  // One audit row, written so the trail outlives the data. Deleting the
  // documents must not delete the record that they were deleted.
  setAuditEvents((prev) => [
    {
      id: `aud-${Date.now()}-lab-${id}`,
      timestamp: getNowStamp(),
      actor,
      action: 'CLINIC_DELETED',
      entity_type: 'DentalLab',
      entity_id: id,
      entity_ref: lab.name,
      notes:
        `Deleted ${lab.name} with ${impact.cases} case(s), ${impact.invoices} invoice(s), ` +
        `${impact.payments} payment(s), ${impact.advances} advance(s), ${impact.adjustments} adjustment(s). ` +
        `Billed PKR ${impact.totalBilled.toLocaleString()}, paid PKR ${impact.totalPaid.toLocaleString()}.`,
    },
    ...prev,
  ]);

  setLabs(after.labs);
  setCases(after.cases);
  setInvoices(after.invoices);
  setAdvancePayments(after.advancePayments);
  setAccountAdjustments(after.accountAdjustments);
  setJournalEntries(after.journalEntries);
  setLabContacts(after.labContacts);
  setLabAddresses(after.labAddresses);
  setPricingOverrides(after.pricingOverrides);
  setLabReviews(after.labReviews);
  setDoctorPreferences(after.doctorPreferences);
  setQcInspections(after.qcInspections);
  setCaseNotes(after.caseNotes);
  setCaseAttachments(after.caseAttachments);
  setNotifications(after.notifications);
  setSavedVouchers(after.savedVouchers);
  setReconciliationItems(after.reconciliationItems);

  showToast(
    `${lab.name} deleted — ${impact.cases} case(s) and ${impact.invoices} invoice(s) removed with it.`,
    'success'
  );
};

  // Bulk clinic re-assignment (audit C3): deleting a clinic is blocked while
  // cases/invoices reference it, so this moves the case records (and their
  // invoices) to another clinic in one step. Advances/adjustments are money
  // rows and stay put — they keep blocking deletion on purpose.
  const reassignLabRecords = useCallback((fromLabId: string, toLabId: string): boolean => {
    const target = labs.find((l) => l.id === toLabId);
    if (!target || fromLabId === toLabId) return false;
    const stamp = getNowStamp();

    /* Receipts are stamped with the clinic too - on every nested slice and on
       the journal each slice posted to. Move them with the invoice, or
       commission and statements keep crediting the old clinic. One receipt
       journal cannot name two clinics, so a receipt shared with an invoice
       outside the move is refused rather than mis-attributed. */
    const movingInvoiceIds = new Set(invoices.filter((inv) => inv.lab_id === fromLabId).map((inv) => inv.id));
    const sharedReceipt = invoices.some(
      (inv) => movingInvoiceIds.has(inv.id) &&
        (inv.payments || []).some((p) => p.journal_id &&
          invoices.some((other) => !movingInvoiceIds.has(other.id) &&
            (other.payments || []).some((op) => op.journal_id === p.journal_id))),
    );
    if (sharedReceipt) {
      showToast(`Cannot move records to ${target.name}: a receipt is shared with a clinic outside the move.`, 'error');
      return false;
    }

    const receiptJournalStamps = new Map<string, { lab_id: string; lab_name: string }>();
    const movedPaymentsByInvoice = new Map<string, PaymentRecord[]>();
    for (const inv of invoices) {
      if (inv.lab_id !== fromLabId) continue;
      movedPaymentsByInvoice.set(
        inv.id,
        (inv.payments || []).map((p) => {
          if (p.journal_id) receiptJournalStamps.set(p.journal_id, { lab_id: target.id, lab_name: target.name });
          return { ...p, lab_id: target.id, lab_name: target.name };
        }),
      );
    }
    setCases((prev) =>
      prev.map((c) => (c.lab_id === fromLabId ? { ...c, lab_id: target.id, lab_name: target.name, updated_at: stamp } : c))
    );
    setInvoices((prev) =>
      prev.map((inv) => {
        if (inv.lab_id !== fromLabId) return inv;
        const payments = movedPaymentsByInvoice.get(inv.id) ?? inv.payments;
        return { ...inv, lab_id: target.id, lab_name: target.name, payments };
      })
    );
    if (receiptJournalStamps.size > 0) {
      setJournalEntries((prev) =>
        prev.map((j) => {
          const stampTo = receiptJournalStamps.get(j.id);
          return stampTo ? { ...j, lab_id: stampTo.lab_id, lab_name: stampTo.lab_name } : j;
        }),
      );
    }
    showToast(`Moved all cases and invoices to ${target.name}.`, 'success');
    return true;
  }, [labs, invoices, setCases, setInvoices, setJournalEntries, showToast]);

  const addLabContact = useCallback((contact: Omit<LabContact, 'id'>) => {
    if (user && !can(user, 'contacts:edit')) throw new Error(deniedTooltip);
    const newC: LabContact = { ...contact, id: `lc-${Date.now()}` };
    if (newC.is_primary) {
      setLabContacts((prev) => prev.map((c) => (c.lab_id === newC.lab_id ? { ...c, is_primary: false } : c)));
    }
    setLabContacts((prev) => [...prev, newC]);
  }, [user, setLabContacts]);

  const deleteLabContact = useCallback((id: string) => {
    if (user && !can(user, 'contacts:edit')) throw new Error(deniedTooltip);
    setLabContacts((prev) => prev.filter((c) => c.id !== id));
  }, [user, setLabContacts]);

  const addLabAddress = useCallback((address: Omit<LabAddress, 'id'>) => {
    if (user && !can(user, 'contacts:edit')) throw new Error(deniedTooltip);
    const newA: LabAddress = { ...address, id: `la-${Date.now()}` };
    if (newA.is_default) {
      setLabAddresses((prev) => prev.map((a) => (a.lab_id === newA.lab_id ? { ...a, is_default: false } : a)));
    }
    setLabAddresses((prev) => [...prev, newA]);
  }, [user, setLabAddresses]);

  const deleteLabAddress = useCallback((id: string) => {
    if (user && !can(user, 'contacts:edit')) throw new Error(deniedTooltip);
    setLabAddresses((prev) => prev.filter((a) => a.id !== id));
  }, [user, setLabAddresses]);

  const addPricingOverride = useCallback((override: Omit<LabPricingOverride, 'id'>) => {
    if (user && !can(user, 'pricing:edit')) throw new Error(deniedTooltip);
    const newPO: LabPricingOverride = { ...override, id: `lpo-${Date.now()}` };
    const previous = (pricingOverrides || []).find(
      (p) => p.lab_id === override.lab_id && p.case_type_id === override.case_type_id,
    );
    setPricingOverrides((prev) => [...prev.filter((p) => !(p.lab_id === override.lab_id && p.case_type_id === override.case_type_id)), newPO]);
    // A contract price changes what future cases bill, so it is a money write
    // and leaves a trail with the old and new amount.
    setAuditEvents((prev) => [{
      id: genId('aud'),
      timestamp: getNowStamp(),
      actor: user ? user.name : 'System',
      action: previous ? 'PRICING_OVERRIDE_UPDATED' : 'PRICING_OVERRIDE_ADDED',
      entity_type: 'lab_pricing_override',
      entity_id: newPO.id,
      entity_ref: newPO.case_type_name,
      old_state: previous ? { custom_price: previous.custom_price, effective_date: previous.effective_date } : undefined,
      new_state: {
        lab_id: newPO.lab_id,
        case_type_id: newPO.case_type_id,
        standard_price: newPO.standard_price,
        custom_price: newPO.custom_price,
        effective_date: newPO.effective_date,
      },
    }, ...prev]);
  }, [user, pricingOverrides, setPricingOverrides, setAuditEvents, genId]);

  const deletePricingOverride = useCallback((id: string, authority?: SystemAuthority) => {
    if (!hasAuthority(user, 'pricing:edit', authority)) throw new Error(deniedTooltip);
    const removed = (pricingOverrides || []).find((p) => p.id === id);
    setPricingOverrides((prev) => prev.filter((p) => p.id !== id));
    if (removed) {
      setAuditEvents((prev) => [{
        id: genId('aud'),
        timestamp: getNowStamp(),
        actor: user ? user.name : 'System',
        action: 'PRICING_OVERRIDE_DELETED',
        entity_type: 'lab_pricing_override',
        entity_id: removed.id,
        entity_ref: removed.case_type_name,
        old_state: { custom_price: removed.custom_price, effective_date: removed.effective_date },
      }, ...prev]);
    }
  }, [user, pricingOverrides, setPricingOverrides, setAuditEvents, genId]);

  // Doctor Preferred Lab
  const setDoctorPreferredLab = useCallback((doctorName: string, labId: string, labName: string) => {
    if (!doctorName || !doctorName.trim()) return;
    setDoctorPreferences((prev) => {
      // Normalised here rather than at each caller: this row is MATCHED back
      // to a case by comparing lowercased doctor names, so a preference saved
      // as "Dr. Tariq" would never match a case stored as "Tariq".
      const cleanName = stripDoctorHonorific(doctorName);
      const filtered = (prev || []).filter((dp) => (dp?.doctor_name || '').toLowerCase() !== cleanName.toLowerCase());
      return [
        ...filtered,
        {
          id: `dpl-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          doctor_name: cleanName,
          lab_id: labId,
          lab_name: labName,
          created_at: getTodayStr()
        }
      ];
    });
  }, [setDoctorPreferences]);

  const getDoctorPreferredLab = useCallback((doctorName: string) => {
    if (!doctorName || !doctorName.trim()) return undefined;
    // Stripped here for the same reason the setter strips: the row is stored
    // bare, so a lookup carrying the honorific has to drop it too or the two
    // halves of one feature disagree and the preference silently stops firing.
    const cleanName = stripDoctorHonorific(doctorName).toLowerCase();
    if (!cleanName) return undefined;
    return (doctorPreferences || []).find((dp) => (dp?.doctor_name || '').toLowerCase().trim() === cleanName);
  }, [doctorPreferences]);

  // Case Types CRUD
  const addCaseType = useCallback((ct: Omit<CaseType, 'id' | 'created_at'>) => {
    if (user && !can(user, 'catalog:edit')) throw new Error(deniedTooltip);
    const newCT: CaseType = {
      ...ct,
      id: `ct-${Date.now()}`,
      created_at: getTodayStr()
    };
    setCaseTypes((prev) => [...prev, newCT]);
  }, [user, setCaseTypes]);

  const updateCaseType = useCallback((id: string, updates: Partial<CaseType>) => {
    if (user && !can(user, 'catalog:edit')) throw new Error(deniedTooltip);
    setCaseTypes((prev) => prev.map((ct) => (ct.id === id ? { ...ct, ...updates } : ct)));
  }, [user, setCaseTypes]);

  /* A product is an identity that cases and invoices COPY onto their rows
     (`case_type_id`). Deleting it while any row still names it leaves an
     identity no selector can show or repair - and `syncCore` rebuilds
     `case_types` from this state, so the row is really gone after the next
     save. Refuse, with the counts, before touching state; the reassign path is
     `updateCase` with another product (it also syncs the invoice snapshot). */
  const deleteCaseType = useCallback((id: string, authority?: SystemAuthority) => {
    if (!hasAuthority(user, 'catalog:edit', authority)) throw new Error(deniedTooltip);
    const linkedCases = (cases || []).filter((c) => c.case_type_id === id).length;
    const linkedInvoices = (invoices || []).filter((i) => i.case_type_id === id).length;
    if (linkedCases > 0 || linkedInvoices > 0) {
      throw new Error(
        `Cannot delete this product: ${linkedCases} case(s) and ${linkedInvoices} invoice(s) still use it. Reassign them to another product first.`,
      );
    }
    setCaseTypes((prev) => prev.filter((ct) => ct.id !== id));
  }, [user, cases, invoices, setCaseTypes]);

  // Billing & Invoices
  const bulkMarkPaid = useCallback((invoiceIds: string[], paymentDate?: string, authority?: SystemAuthority) => {
    if (!hasPostAuthority(user, 'payment:bulk', authority)) throw new Error(deniedTooltip);
    const today = paymentDate || getTodayStr();

    // Unique payment number PER invoice: generatePaymentNumber() reads the
    // stale pre-update state, so calling it inside the map handed every
    // invoice in the batch the same PAY- number and the payments.payment_number
    // UNIQUE constraint aborted the whole SQLite sync transaction.
    const basePayNum = generatePaymentNumber();
    const payNumFor = (invId: string) =>
      invoiceIds.length > 1 ? `${basePayNum}-${invoiceIds.indexOf(invId) + 1}` : basePayNum;

    /* Build the whole settlement plan from the committed snapshot BEFORE the
       setter. The journals and audit rows used to be pushed into external
       arrays from inside the setInvoices updater: a replayed updater
       duplicated them, and when the updater ran after the arrays were read
       they were lost entirely. An updater must be pure: state in, state out. */
    const actor = user ? user.name : 'System';
    const settled: Invoice[] = [];
    const newJournals: JournalEntry[] = [];
    const newAudits: AuditEvent[] = [];
    for (const inv of invoices) {
      if (!invoiceIds.includes(inv.id)) continue;
      // Net due must respect stored credit notes, or the settlement records
      // amount_paid beyond what the clinic actually owes.
      const credits = inv.credit_notes_total || 0;
      const remaining = inv.final_amount - credits - inv.amount_paid;
      if (remaining <= 0) continue;

      const payNum = payNumFor(inv.id);
      const paymentId = `pay-${Date.now()}-${inv.id}`;
      const newPayment: PaymentRecord = {
        id: paymentId,
        payment_number: payNum,
        receipt_number: `REC-${payNum.replace('PAY-', '')}`,
        invoice_id: inv.id,
        invoice_number: inv.invoice_number,
        case_id: inv.case_id,
        case_number: inv.case_number,
        lab_id: inv.lab_id,
        lab_name: inv.lab_name,
        amount: remaining,
        payment_method: 'bank',
        payment_date: today,
        status: 'posted',
        notes: 'Bulk payment settlement',
        recorded_by: actor,
        allocations: [
          buildInvoiceAllocation({
            payment: { id: paymentId, payment_number: payNum, amount: remaining } as PaymentRecord,
            invoice: inv,
            actor,
          }),
        ],
      };

      newJournals.push(buildPaymentJournal(newPayment, newPayment.allocations || [], 0, actor));

      newAudits.push({
        id: `aud-${Date.now()}-${inv.id}`,
        timestamp: getNowStamp(),
        actor,
        action: 'BULK_PAYMENT_RECORDED',
        entity_type: 'Invoice',
        entity_id: inv.id,
        entity_ref: inv.invoice_number,
        notes: `Cleared outstanding PKR ${remaining.toLocaleString()} via bulk settlement`
      });

      settled.push({
        ...inv,
        amount_paid: inv.final_amount - credits,
        payment_status: 'paid',
        status_v2: 'paid',
        payments: [newPayment, ...(inv.payments || [])]
      });
    }

    if (settled.length > 0) {
      const settledById = new Map(settled.map((inv) => [inv.id, inv]));
      setInvoices((prev) => prev.map((inv) => settledById.get(inv.id) ?? inv));
      setJournalEntries((prev) => [...newJournals, ...prev]);
      setAuditEvents((prev) => [...newAudits, ...prev]);
    }
    showToast(`Bulk payment recorded for ${invoiceIds.length} invoice(s).`, 'success');
  }, [user, invoices, generatePaymentNumber, setInvoices, setJournalEntries, setAuditEvents, showToast]);

  const deleteInvoice = useCallback((id: string, authority?: SystemAuthority) => {
    /* Voiding is Accounting, not a correction. The drawer renders the button
       visually disabled without this, but a greyed button is cosmetic — this
       is the gate that keeps a read-only role from deleting an invoice and
       its journal. No user is a denial unless the caller declares a system
       call (see SystemAuthority). */
    if (!hasPostAuthority(user, 'invoice:void', authority)) {
      showToast(deniedTooltip, 'error');
      try {
        auditRepo.log({
          actor: user ? user.name : 'System',
          action: 'rbac.denied',
          entity_type: 'permission',
          entity_id: 'invoice:void',
          entity_ref: id,
          reason: 'insufficient_permission',
          notes: 'Denied: invoice:void',
        });
      } catch { /* the denial must not hinge on the audit write */ }
      return;
    }
    const target = invoices.find((inv) => inv.id === id);
    if (!target) return;

    // Money integrity: an invoice that has a recorded payment cannot silently
    // vanish — the voucher has to be deleted from Billing first.
    const recordedPayments = target.payments || [];
    if (recordedPayments.length > 0) {
      showToast(
        `Cannot void ${target.invoice_number}: it has ${recordedPayments.length} recorded payment(s). Delete the voucher from Billing first.`,
        'error'
      );
      return;
    }

    /* Same rule for applied credit: voiding the invoice would strand the
       note's credit (posted in the ledger, never applicable again). */
    const hasAppliedCredit =
      (target.credit_notes_total || 0) > 0 ||
      accountAdjustments.some((a) => (a.allocations || []).some((alloc) => alloc.invoice_id === id));
    if (hasAppliedCredit) {
      showToast(
        `Cannot void ${target.invoice_number}: it carries PKR ${(target.credit_notes_total || 0).toLocaleString()} of applied credit. Reverse or reassign the credit note first.`,
        'error'
      );
      return;
    }

    // Voiding = removing the invoice AND retiring its issuance journal. It used
    // to write a compensating reversal and KEEP the original, and since the
    // ledger read neither, the pair outlived the invoice and was re-written on
    // every save. Removing the posting is what keeps the books true.
    const actor = user ? user.name : 'System';
    const origJournal = journalEntries.find(
      (j) => j.reference_type === 'invoice' && j.reference_id === id
    );
    if (origJournal) {
      setJournalEntries((prev) => prev.filter((j) => j.id !== origJournal.id));
    }

    const auditEvt: AuditEvent = {
      id: `aud-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      timestamp: getNowStamp(),
      actor,
      action: 'INVOICE_VOIDED',
      entity_type: 'Invoice',
      entity_id: id,
      entity_ref: target.invoice_number,
      notes: `Voided invoice ${target.invoice_number} (PKR ${target.final_amount.toLocaleString()}) for ${target.lab_name}`
    };
    setAuditEvents((prev) => [auditEvt, ...prev]);

    setInvoices((prev) => prev.filter((inv) => inv.id !== id));
    showToast(`Invoice ${target.invoice_number} voided — ledger reversed and audit trail updated.`, 'success');
  }, [user, invoices, accountAdjustments, journalEntries, setJournalEntries, setAuditEvents, setInvoices, showToast]);

  /**
   * A credit note is clinic money, not invoice money: it pays down the oldest
   * open invoices first, exactly like a receipt. `credit_notes_total` is the
   * only per-invoice trace of that allocation, so every later edit or delete
   * has to move the same aggregate or the invoice and the ledger disagree.
   */
  const creditAdjustedInvoice = useCallback((inv: Invoice, nextCredits: number): Invoice => {
    const finalAmount = inv.final_amount || 0;
    const amountPaid = inv.amount_paid || 0;
    const nextStatus = inv.status_v2 === 'voided'
      ? inv.status_v2
      : deriveInvoiceStatus(finalAmount, amountPaid, inv.due_date, nextCredits);
    const settled = amountPaid >= finalAmount - nextCredits;
    return {
      ...inv,
      credit_notes_total: nextCredits,
      status_v2: nextStatus,
      payment_status: settled ? 'paid' : amountPaid > 0 || nextCredits > 0 ? 'partial' : 'unpaid',
    };
  }, []);

  /**
   * Reverse a credit. The invoice named on the adjustment (older invoice-issued
   * notes) goes first; otherwise the newest credited invoices are unwound first,
   * the mirror of FIFO. Either way the clinic's total credits stay equal to the
   * notes that remain.
   */
  const reverseClinicCredit = useCallback((labId: string, amount: number, preferredInvoiceId?: string) => {
    if (!(amount > 0)) return;
    setInvoices((prev) => {
      let remaining = amount;
      const candidates = prev
        .filter((inv) => inv.lab_id === labId && (inv.credit_notes_total || 0) > 0)
        .sort((a, b) => {
          if (preferredInvoiceId) {
            if (a.id === preferredInvoiceId) return -1;
            if (b.id === preferredInvoiceId) return 1;
          }
          // Booking day first - issue_date is rewritten to the delivery date.
          const da = a.created_at || a.issue_date || '';
          const db = b.created_at || b.issue_date || '';
          if (da !== db) return da < db ? 1 : -1;
          return (b.invoice_number || '').localeCompare(a.invoice_number || '');
        });

      const updates = new Map<string, number>();
      for (const inv of candidates) {
        if (remaining <= 0) break;
        const take = Math.min(inv.credit_notes_total || 0, remaining);
        if (take > 0) {
          updates.set(inv.id, (inv.credit_notes_total || 0) - take);
          remaining -= take;
        }
      }

      if (updates.size === 0) return prev;
      return prev.map((inv) => {
        const nextCredits = updates.get(inv.id);
        return nextCredits === undefined ? inv : creditAdjustedInvoice(inv, nextCredits);
      });
    });
  }, [setInvoices, creditAdjustedInvoice]);

  /**
   * Undo recorded credit-note applications on the exact invoices they paid.
   *
   * The records carry the invoice ids, so this never has to guess which
   * invoice's credit belonged to which note — the failure mode that let two
   * notes spend the same money.
   */
  const reverseCreditAllocations = useCallback((
    allocations: { invoice_id: string; amount: number }[],
  ) => {
    if (!allocations.length) return;
    setInvoices((prev) => {
      const byInvoice = new Map<string, number>();
      for (const allocation of allocations) {
        byInvoice.set(
          allocation.invoice_id,
          (byInvoice.get(allocation.invoice_id) || 0) + (allocation.amount || 0),
        );
      }
      return prev.map((inv) => {
        const amount = byInvoice.get(inv.id);
        if (!amount) return inv;
        return creditAdjustedInvoice(
          inv,
          Math.max(0, (inv.credit_notes_total || 0) - amount),
        );
      });
    });
  }, [setInvoices, creditAdjustedInvoice]);

  const recordAccountAdjustment = useCallback((
    labId: string,
    type: 'credit_note' | 'debit_adjustment' | 'refund',
    amount: number,
    reason: string,
    referenceNumber?: string,
    attachments?: PaymentAttachment[],
    date?: string
  ): AccountAdjustment => {
    const action = type === 'credit_note' ? 'credit:issue'
      : type === 'refund' ? 'refund:issue'
      : 'debit:issue';
    if (user && !canPost(user, action as any)) throw new Error(deniedTooltip);
    const lab = labs.find((l) => l.id === labId);
    const labName = lab ? lab.name : 'Dental Clinic';
    const adjNum = generateAdjustmentNumber(type) || `${type === 'credit_note' ? 'CR' : type === 'debit_adjustment' ? 'DR' : 'REF'}-${Date.now()}`;
    const nowStr = getNowStamp();

    /* A refund hands held advance credit back in cash, so the wallet must give
       up the same money (FIFO, oldest deposit first) or the clinic keeps the
       credit AND the refund and can spend it again on an invoice. No credit
       behind it means no refund: the payout would not be backed by anything
       the clinic holds. */
    let refundedAdvances: AdvancePayment[] | null = null;
    let walletBefore = 0;
    if (type === 'refund') {
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('Refund amount must be greater than zero.');
      }
      walletBefore = advancePayments
        .filter((a) => a.lab_id === labId)
        .reduce((sum, a) => sum + advanceRemaining(a), 0);
      const { advances: nextAdvances, applied } = allocateAdvancesFifo(advancePayments, labId, amount);
      if (applied < amount - 0.005) {
        throw new Error(
          `Refund blocked: ${labName} holds PKR ${roundMoney(walletBefore).toLocaleString()} of advance credit, not PKR ${amount.toLocaleString()}.`,
        );
      }
      refundedAdvances = nextAdvances;
    }

    const newId = `adj-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const newAdj: AccountAdjustment = {
      id: newId,
      adjustment_number: adjNum,
      lab_id: labId,
      lab_name: labName,
      type,
      amount,
      reason,
      // Business date first: a backdated refund/adjustment files at its
      // transaction date; created_at stays the record time.
      date: date || nowStr.split(' ')[0],
      reference_number: referenceNumber,
      recorded_by: user ? user.name : 'Staff',
      created_at: nowStr,
      attachments: attachments || [],
      /* Explicitly unapplied. Without the empty record this note would read as
         legacy and the FIFO replay could hand it another note's invoice credit,
         which is the inference the allocation records exist to end. */
      allocations: [],
    };

    /* Ledger only. A Record Adjustment entry is a journal line on the clinic's
       account: it moves the closing balance and nothing else. It never pays
       down, discounts or otherwise settles an invoice — invoices are settled by
       payments, and an unapplied credit is what the ledger shows as a credit
       row. (2.30–2.31 applied credit notes FIFO at this point, which dropped an
       invoice's remaining due and could flip it to Paid with no payment behind
       it — not what the operator recorded.) */
    /* The row alone is not the record: a refund is cash out and a credit note
       moves the receivable, so the journal and the audit line are the other
       half of the document (ML-13). The plan is the tested domain answer for
       exactly what to store, post and log. */
    const postingPlan = planAdjustmentCreated({
      adjustment: newAdj,
      actor: user ? user.name : 'Staff',
    });
    setAccountAdjustments((prev) => [postingPlan.adjustment ?? newAdj, ...prev]);
    if (postingPlan.journal) setJournalEntries((prev) => [postingPlan.journal!, ...prev]);
    setAuditEvents((prev) => [...postingPlan.auditEvents, ...prev]);

    /* Apply the wallet half of the refund only after the document exists, and
       leave an audit row with the old → new credit so the cash payout and the
       credit it consumed can be reconciled later. */
    if (refundedAdvances) {
      setAdvancePayments(refundedAdvances);
      setAuditEvents((prev) => [
        {
          id: genId('aud'),
          timestamp: nowStr,
          actor: user ? user.name : 'Staff',
          action: 'ADVANCE_REFUNDED',
          entity_type: 'advance_payment',
          entity_id: newAdj.id,
          entity_ref: adjNum,
          old_state: { advance_credit: roundMoney(walletBefore) },
          new_state: { advance_credit: roundMoney(walletBefore - amount) },
          notes: `Refund ${adjNum} consumed PKR ${amount.toLocaleString()} of held advance credit for ${labName}.`,
        },
        ...prev,
      ]);
    }

    pushNotifications(
      buildAdjustmentNotification({ id: genId('notif'), kind: type, adjNum, labId, labName, amount, reason, at: nowStr }),
    );

    return postingPlan.adjustment ?? newAdj;
  }, [user, labs, advancePayments, setAdvancePayments, setAuditEvents, generateAdjustmentNumber, pushNotifications, setAccountAdjustments, setJournalEntries, genId]);

  /**
   * Remove an adjustment and undo its money effect.
   *
   * For every document recorded by the current build the ledger row IS the
   * effect, so deleting one just drops the row. Notes recorded by 2.30–2.31
   * were applied FIFO to invoices before that rule changed, so the portion
   * still sitting in invoice credits is unwound — `attributedCreditTotal`
   * reads it off the replay instead of assuming the whole note landed, which
   * would strip an unrelated note's credit off the invoices.
   */
  const deleteAccountAdjustment = useCallback((id: string): boolean => {
    /* Money authority, enforced at the write, not only in the drawer that
       opened the confirm. A read-only role must not move a clinic's balance
       through an adjustment. */
    if (user && !canPost(user, 'payment:edit')) {
      showToast(deniedTooltip, 'error');
      try {
        auditRepo.log({
          actor: user.name,
          action: 'rbac.denied',
          entity_type: 'permission',
          entity_id: 'payment:edit',
          entity_ref: id,
          reason: 'insufficient_permission',
          notes: 'Denied: payment:edit (adjustment delete)',
        });
      } catch { /* the denial must not hinge on the audit write */ }
      return false;
    }
    const adj = accountAdjustments.find((a) => a.id === id);
    if (!adj) return false;
    /* Reverse exactly what this note credited. A note with recorded
       applications names its invoices; a legacy note falls back to the replay
       the old build left behind. */
    const recorded = adj.allocations || [];
    if (recorded.length > 0) {
      reverseCreditAllocations(recorded);
    } else {
      const applied = attributedCreditTotal(id, invoices, accountAdjustments);
      if (applied > 0) reverseClinicCredit(adj.lab_id, applied, adj.invoice_id);
    }
    /* The document goes, its posting goes, and the audit line STAYS: a deleted
       adjustment must still be explainable later (ML-13). */
    const postingPlan = planAdjustmentDeleted({
      adjustment: adj,
      actor: user ? user.name : 'Staff',
    });
    setAccountAdjustments((prev) => prev.filter((a) => a.id !== id));
    if (postingPlan.removeJournalId) {
      setJournalEntries((prev) => prev.filter((j) => j.id !== postingPlan.removeJournalId));
    }
    setAuditEvents((prev) => [...postingPlan.auditEvents, ...prev]);
    return true;
  }, [user, accountAdjustments, invoices, reverseCreditAllocations, reverseClinicCredit, setAccountAdjustments, setJournalEntries, setAuditEvents, showToast]);

  /**
   * Correct an adjustment in place. Amount, reason, date and reference are
   * editable; the document type stays fixed because the number prefix (CR/DR/
   * REF) and the posted journal both derive from it.
   *
   * Changing the amount reverses exactly what the note had applied: recorded
   * applications on their own invoices, a legacy note through the replay. The
   * corrected note is left UNAPPLIED — automatically re-spending it (the old
   * FIFO behaviour) is the inference this model removed. The reconciliation
   * wizard lists it so the application is an operator decision.
   */
  const updateAccountAdjustment = useCallback((
    id: string,
    patch: { amount?: number; reason?: string; date?: string; reference_number?: string }
  ): boolean => {
    /* Editing a credit note is the same authority as issuing one; picking by
       type keeps the drawer's per-type permissions honest. */
    const adjForPerm = accountAdjustments.find((a) => a.id === id);
    const action =
      adjForPerm?.type === 'credit_note' ? 'credit:issue'
      : adjForPerm?.type === 'refund' ? 'refund:issue'
      : 'debit:issue';
    if (user && !canPost(user, action)) {
      showToast(deniedTooltip, 'error');
      try {
        auditRepo.log({
          actor: user.name,
          action: 'rbac.denied',
          entity_type: 'permission',
          entity_id: action,
          entity_ref: id,
          reason: 'insufficient_permission',
          notes: `Denied: ${action} (adjustment edit)`,
        });
      } catch { /* the denial must not hinge on the audit write */ }
      return false;
    }
    const adj = adjForPerm;
    if (!adj) return false;

    const nextAmount = patch.amount === undefined ? adj.amount : patch.amount;
    if (!Number.isFinite(nextAmount) || nextAmount <= 0) return false;

    if (nextAmount !== adj.amount) {
      const recorded = adj.allocations || [];
      if (recorded.length > 0) {
        reverseCreditAllocations(recorded);
      } else {
        const applied = attributedCreditTotal(id, invoices, accountAdjustments);
        if (applied > 0) reverseClinicCredit(adj.lab_id, applied, adj.invoice_id);
      }
    }

    const updated: AccountAdjustment = {
      ...adj,
      amount: nextAmount,
      reason: patch.reason === undefined ? adj.reason : patch.reason,
      date: patch.date === undefined ? adj.date : patch.date,
      reference_number:
        patch.reference_number === undefined ? adj.reference_number : patch.reference_number,
      /* A corrected value releases its old applications above, so the stored
         records must go with them. */
      allocations: nextAmount === adj.amount ? adj.allocations : [],
    };
    const postingPlan = planAdjustmentUpdated({
      before: adj,
      after: updated,
      actor: user ? user.name : 'Manager',
    });
    setAccountAdjustments((prev) => prev.map((a) => (a.id === id ? (postingPlan.adjustment ?? updated) : a)));

    // One posting, corrected in place: a correction edits the entry, it does
    // not retire one journal and mint another (ML-13).
    if (postingPlan.journal) {
      const planned = postingPlan.journal;
      setJournalEntries((prev) => {
        if (!prev.some((j) => j.id === planned.id)) return [planned, ...prev];
        return prev.map((j) =>
          j.id === planned.id
            ? { ...planned, journal_number: j.journal_number, created_at: j.created_at }
            : j
        );
      });
    }
    setAuditEvents((prev) => [...postingPlan.auditEvents, ...prev]);
    return true;
  }, [accountAdjustments, user, invoices, reverseCreditAllocations, reverseClinicCredit, setAccountAdjustments, setJournalEntries, setAuditEvents, showToast]);

  /**
   * Align legacy-shaped voucher numbers with the year format a type already
   * prints. The plan is computed from the CURRENT rows and the same permission
   * that governs issuing/correcting that type, so a read-only role cannot move
   * a voucher number. Only the number changes — amount, applications and the
   * posted journal are untouched — and every old → new pair is audited.
   */
  const renumberLegacyAdjustmentNumbers = useCallback((): number => {
    const { changes } = planLegacyAdjustmentRenumbering(accountAdjustments);
    if (!changes.length) return 0;

    const permitted = changes.filter((c) => {
      const action =
        c.type === 'debit_adjustment' ? 'debit:issue' : c.type === 'refund' ? 'refund:issue' : 'credit:issue';
      return !user || canPost(user, action);
    });
    if (!permitted.length) {
      showToast(deniedTooltip, 'error');
      return 0;
    }

    const byId = new Map(permitted.map((c) => [c.id, c]));
    /* The posted journal prints the voucher, so it follows the new number. */
    setJournalEntries((prev) => applyAdjustmentRenumberingToJournals(prev, permitted));
    setAccountAdjustments((prev) =>
      prev.map((adj) => {
        const change = byId.get(adj.id);
        if (!change) return adj;
        return {
          ...adj,
          adjustment_number: change.to,
          /* A credit note that printed the old serial as its credit-note number
             follows the renumbering; one without it stays without it. */
          ...(adj.credit_note_number === change.from ? { credit_note_number: change.to } : {}),
        };
      }),
    );

    const actor = user ? user.name : 'System';
    const stamp = new Date().toISOString();
    try {
      for (const c of permitted) {
        auditRepo.log({
          actor,
          action: 'adjustment.renumbered',
          entity_type: 'account_adjustment',
          entity_id: c.id,
          entity_ref: c.to,
          old_state: { adjustment_number: c.from },
          new_state: { adjustment_number: c.to },
          notes: `Legacy voucher ${c.from} renumbered to ${c.to} to continue the year format.`,
        });
      }
      setAuditEvents((prev) => [
        ...permitted.map((c, i) => ({
          id: `aud-${Date.now()}-${i}`,
          timestamp: stamp,
          actor,
          action: 'adjustment.renumbered',
          entity_type: 'account_adjustment',
          entity_id: c.id,
          entity_ref: c.to,
          old_state: { adjustment_number: c.from },
          new_state: { adjustment_number: c.to },
          notes: `Legacy voucher ${c.from} renumbered to ${c.to} to continue the year format.`,
        })),
        ...prev,
      ]);
    } catch {
      /* numbering must not hinge on the audit write */
    }

    showToast(
      `${permitted.length} legacy voucher number${permitted.length === 1 ? '' : 's'} aligned to the year format.`,
      'success',
    );
    return permitted.length;
  }, [accountAdjustments, user, setJournalEntries, setAccountAdjustments, setAuditEvents, showToast]);

  // ==========================================
  // PAYMENTS & RECEIVABLES 2.0 ENGINE
  // ==========================================

  // V2 cashier command flows — rules in services/transactionDomain.ts,
  // state sequencing in useTransactionCommands (audit F2 continuation).
  const {
    recordTransactionV2,
    recordAdvanceDepositV2,
    /* Exposed so the reconciliation panel can actually reconcile. Both were
       built, returned by the hook and then never surfaced: they were not on
       this context type and not destructured here, so no component could call
       them and the Bank Statement Reconciliation report stayed permanently
       empty even though every payment created an item to reconcile. */
    reconcileItemV2,
    flagReconciliationExceptionV2,
    applyAdvanceCreditV2,
    applyCreditNoteToInvoiceV2,
    updateAdvancePaymentV2,
    issueCreditNoteV2,
    deletePaymentV2,
    updatePaymentAmountV2,
    updatePaymentV2,
  } = useTransactionCommands({
    labs,
    invoices,
    setInvoices,
    advancePayments,
    setAdvancePayments,
    accountAdjustments,
    setAccountAdjustments,
    journalEntries,
    setJournalEntries,
    auditEvents,
    setAuditEvents,
    reconciliationItems,
    setReconciliationItems,
    allPayments,
    actorName: user ? user.name : '',
    user,
    pushNotifications,
    genId,
    saveVoucherToSystem,
  });

  // Notifications (mark/archive/delete/add live in useNotificationsDomain)

  // Settings
  const updateUserPreferences = useCallback((prefs: Partial<UserPreferences>) => {
    setUserPreferences((prev) => ({ ...prev, ...prefs }));
  }, [setUserPreferences]);

  // Clinic scope (RBAC v2): a user with no assignment rows sees every clinic;
  // assignments narrow visibility to exactly those labs. Every clinic-owned
  // collection the context publishes comes from this one scoped view - the raw
  // state stays in the domain hooks and the SQLite sync, never in the UI.
  const allowedLabIds = useMemo(() => allowedLabIdsFor(user), [user]);
  const rawClinicScope = useMemo(
    () => buildClinicScope({
      allowedLabIds,
      labs, invoices, advancePayments, accountAdjustments, cases,
      caseNotes, caseAttachments, qcInspections, savedVouchers,
      journalEntries, auditEvents, reconciliationItems,
    }),
    [
      allowedLabIds, labs, invoices, advancePayments, accountAdjustments, cases,
      caseNotes, caseAttachments, qcInspections, savedVouchers,
      journalEntries, auditEvents, reconciliationItems,
    ],
  );
  /* Structural sharing: a case edit re-scopes ALL collections, but only the
     case list actually changed. Reusing the untouched arrays keeps every
     downstream memo keyed on invoices/payments/journals from re-running. */
  const clinicScopeRef = useRef<ClinicScopeResult | null>(null);
  const clinicScope = useMemo(() => {
    const stable = stabilizeClinicScope(clinicScopeRef.current, rawClinicScope);
    clinicScopeRef.current = stable;
    return stable;
  }, [rawClinicScope]);

  // A case id from a stale search hit or an old notification must not open
  // another clinic's dossier in the detail modal.
  const guardedSetSelectedCaseForModal = useCallback((c: DentalCase | null) => {
    if (c && allowedLabIds && !allowedLabIds.has(c.lab_id)) return;
    setSelectedCaseForModal(c);
  }, [allowedLabIds]);
  const visibleSelectedCaseForModal = useMemo(
    () => (selectedCaseForModal && allowedLabIds && !allowedLabIds.has(selectedCaseForModal.lab_id)
      ? null
      : selectedCaseForModal),
    [selectedCaseForModal, allowedLabIds],
  );

  /* ── Slices ────────────────────────────────────────────────────────────────
     Each slice is memoized on the fields it carries, so a change in one slice
     never moves the identity of another. The useApp() compatibility value is
     assembled from these same five objects, so the two APIs cannot disagree. */
  const authValue = useMemo<AppAuthSlice>(() => ({
    user,
    signingIn,
    users,
    atRestMigration,
    acknowledgeAtRestMigration,
    roles,
  }), [user, signingIn, users, atRestMigration, acknowledgeAtRestMigration, roles]);

  const casesValue = useMemo<AppCasesSlice>(() => ({
    cases: clinicScope.cases,
    caseNotes: clinicScope.caseNotes,
    caseAttachments: clinicScope.caseAttachments,
    qcInspections: clinicScope.qcInspections,
    getQcState,
    getQcMetrics,
    overdueCount,
    templates,
    todayStr,
  }), [
    clinicScope.cases, clinicScope.caseNotes, clinicScope.caseAttachments,
    clinicScope.qcInspections, getQcState, getQcMetrics, overdueCount, templates, todayStr,
  ]);

  const billingValue = useMemo<AppBillingSlice>(() => ({
    invoices: clinicScope.invoices,
    allPayments: clinicScope.allPayments,
    advancePayments: clinicScope.advancePayments,
    accountAdjustments: clinicScope.accountAdjustments,
    journalEntries: clinicScope.journalEntries,
    savedVouchers: clinicScope.savedVouchers,
    reconciliationItems: clinicScope.reconciliationItems,
    getLabFinancialSummary,
    getLedgerEntries,
  }), [
    clinicScope.invoices, clinicScope.allPayments, clinicScope.advancePayments,
    clinicScope.accountAdjustments, clinicScope.journalEntries, clinicScope.savedVouchers,
    clinicScope.reconciliationItems, getLabFinancialSummary, getLedgerEntries,
  ]);

  const labsValue = useMemo<AppLabsSlice>(() => ({
    labs: clinicScope.labs,
    labContacts,
    labAddresses,
    pricingOverrides,
    labReviews,
    doctorPreferences,
    caseTypes,
    getDoctorPreferredLab,
  }), [
    clinicScope.labs, labContacts, labAddresses, pricingOverrides, labReviews,
    doctorPreferences, caseTypes, getDoctorPreferredLab,
  ]);

  const notificationsValue = useMemo<AppNotificationsSlice>(() => ({
    notifications,
    unreadCount,
  }), [notifications, unreadCount]);

  const auditValue = useMemo<AppAuditSlice>(() => ({
    auditEvents: clinicScope.auditEvents,
    integrityReport,
  }), [clinicScope.auditEvents, integrityReport]);

  const cascadeValue = useMemo<AppCascadeSlice>(
    () => ({ labDeletionImpact }),
    [labDeletionImpact],
  );

  // Compatibility data slice assembled from domain slices; it cannot carry a
  // field that is absent from any domain slice.
  const dataValue = useMemo<AppDataSlice>(() => ({
    ...casesValue,
    ...billingValue,
    ...labsValue,
    ...notificationsValue,
    ...auditValue,
    ...cascadeValue,
    userPreferences,
    brandingSettings,
  }), [casesValue, billingValue, labsValue, notificationsValue, auditValue, cascadeValue, userPreferences, brandingSettings]);

  /* Commands only - selectors stay in the data slice (see useStableCommands). */
  const actionsValue = useStableCommands({
    login,
    logout,
    addUser,
    updateUser,
    deleteUser,
    changePassword,
    setUserClinicScope,
    setUserPermissions,
    addRole,
    updateRole,
    deleteRole,
    createInitialAdmin,
    runIntegritySelfCheck,
    recordQcCase,
    reconcileItemV2,
    flagReconciliationExceptionV2,
    updateBrandingSettings,
    getBackupData,
    wipeAllData,
    addCase,
    updateCase,
    deleteCase,
    archiveCase,
    restoreCase,
    deleteCasePermanently,
    addCaseNote,
    editCaseNote,
    deleteCaseNote,
    addCaseAttachment,
    deleteCaseAttachment,
    saveAsTemplate,
    deleteTemplate,
    addLab,
    updateLab,
    deleteLab,
    reassignLabRecords,
    addLabContact,
    deleteLabContact,
    addLabAddress,
    deleteLabAddress,
    addPricingOverride,
    deletePricingOverride,
    setDoctorPreferredLab,
    addCaseType,
    updateCaseType,
    deleteCaseType,
    bulkMarkPaid,
    deleteInvoice,
    recordAccountAdjustment,
    deleteAccountAdjustment,
    updateAccountAdjustment,
    renumberLegacyAdjustmentNumbers,
    recordTransactionV2,
    recordAdvanceDepositV2,
    applyAdvanceCreditV2,
    applyCreditNoteToInvoiceV2,
    updateAdvancePaymentV2,
    issueCreditNoteV2,
    deletePaymentV2,
    updatePaymentAmountV2,
    updatePaymentV2,
    saveVoucherToSystem,
    deleteSavedVoucher,
    markNotificationRead,
    markNotificationUnread,
    markAllNotificationsRead,
    clearReadNotifications,
    clearAllNotifications,
    archiveNotification,
    restoreNotification,
    deleteNotification,
    addNotification,
    updateUserPreferences,
  });

  const uiValue = useMemo<AppUiSlice>(() => ({
    currentView,
    setCurrentView: navigate,
    sidebarOpen,
    setSidebarOpen,
    selectedCaseForModal: visibleSelectedCaseForModal,
    setSelectedCaseForModal: guardedSetSelectedCaseForModal,
  }), [
    currentView, navigate, sidebarOpen, setSidebarOpen,
    visibleSelectedCaseForModal, guardedSetSelectedCaseForModal,
  ]);

  const searchValue = useMemo<AppSearchSlice>(() => ({
    searchTerm,
    setSearchTerm,
  }), [searchTerm, setSearchTerm]);

  const settingsValue = useMemo<AppSettingsSlice>(() => ({
    userPreferences,
    brandingSettings,
    updateUserPreferences: actionsValue.updateUserPreferences,
  }), [userPreferences, brandingSettings, actionsValue.updateUserPreferences]);

  const toastValue = useMemo<AppToastSlice>(
    () => ({ toast, showToast, hideToast }),
    [toast, showToast, hideToast],
  );

  // Compatibility value for every existing useApp() consumer: the same surface
  // as before, now assembled from the slices so it can only change when one of
  // them does. Keep this spread in step with the slices above.
  const appContextValue = useMemo<AppContextType>(() => ({
    ...authValue,
    ...dataValue,
    ...actionsValue,
    ...uiValue,
    ...searchValue,
    ...toastValue,
  }), [authValue, dataValue, actionsValue, uiValue, searchValue, toastValue]);
  // The DEV-only demo fixture handle needs the whole surface on demand.
  // Keeping a snapshot here lets the shell subscribe to its own slices instead
  // of re-rendering on every slice change.
  latestAppContext = appContextValue;

  return (
    <AppContext.Provider value={appContextValue}>
      <AppAuthContext.Provider value={authValue}>
        <AppDataContext.Provider value={dataValue}>
          <AppCasesContext.Provider value={casesValue}>
          <AppBillingContext.Provider value={billingValue}>
          <AppLabsContext.Provider value={labsValue}>
          <AppNotificationsContext.Provider value={notificationsValue}>
          <AppAuditContext.Provider value={auditValue}>
          <AppCascadeContext.Provider value={cascadeValue}>
          <AppActionsContext.Provider value={actionsValue}>
            <AppSettingsContext.Provider value={settingsValue}>
            <AppUiContext.Provider value={uiValue}>
              <AppSearchContext.Provider value={searchValue}>
                <AppToastContext.Provider value={toastValue}>
                {children}
              </AppToastContext.Provider>
            </AppSearchContext.Provider>
            </AppUiContext.Provider>
            </AppSettingsContext.Provider>
          </AppActionsContext.Provider>
          </AppCascadeContext.Provider>
          </AppAuditContext.Provider>
          </AppNotificationsContext.Provider>
          </AppLabsContext.Provider>
          </AppBillingContext.Provider>
          </AppCasesContext.Provider>
        </AppDataContext.Provider>
      </AppAuthContext.Provider>
    </AppContext.Provider>
  );
};
let latestAppContext: AppContextType | null = null;

/** Latest assembled app context. Used by the DEV-only demo fixture handle. */
export const getLatestAppContext = (): AppContextType | null => latestAppContext;

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};

/**
 * Non-throwing accessor for surfaces that exist outside the provider:
 * jsdom tests and headless previews render components in isolation. The
 * production path always mounts inside <AppProvider>, so callers that need
 * app state should reach for useApp(); callers that merely want a hint
 * (theme, accent) can degrade gracefully.
 */
export const useOptionalApp = () => useContext(AppContext) ?? null;

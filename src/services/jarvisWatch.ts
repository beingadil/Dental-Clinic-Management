/**
 * Jarvis watches and anomaly notes — the proactive half of phase 2.
 *
 * Two jobs, one home, because both are "tell me before I ask":
 *
 *  - Watch rules. "Tell me when Mir Dental crosses 100k" becomes a stored rule
 *    (clinic, metric, direction, threshold). It is NOT a keyword trigger: the
 *    model calls `watch_add` with typed arguments, and the rule is evaluated
 *    against the same records the screens read. The app's reminder sweeps call
 *    `evaluateWatchRules` on their own cadence, so a tripped rule lands in the
 *    inbox next to the overdue and payment reminders.
 *
 *  - Anomaly notes. Deterministic comparisons the engines already support:
 *    a clinic's billing jumping or falling against last month, and the QC pass
 *    rate dropping. No model call, no invented figures.
 *
 * Everything here is pure and failure-tolerant. Rules persist in localStorage
 * with an in-memory fallback, so the rule store works in tests and in a browser
 * that denies storage.
 */
import type { AppNotification, DentalCase, DentalLab, Invoice, QcInspection } from '../types';
import { invoiceBalanceDue } from './financeDomain';
import { getTodayStr } from '../utils/dateUtils';
import { settingsRepo } from '../db/repos';
import { buildGenericNotification } from './notificationDomain';

export type WatchMetric = 'balance' | 'unpaid_invoices' | 'overdue_cases' | 'qc_pass_rate';
export type WatchDirection = 'above' | 'below';

export const WATCH_METRICS: WatchMetric[] = ['balance', 'unpaid_invoices', 'overdue_cases', 'qc_pass_rate'];

export interface WatchRule {
  id: string;
  createdAt: string;
  /** Exact clinic name, or null for the whole lab. */
  clinic: string | null;
  metric: WatchMetric;
  direction: WatchDirection;
  /** PKR for `balance`, a count for the others, a percentage for `qc_pass_rate`. */
  threshold: number;
  /** The operator's own words, kept so the rule reads back the way they said it. */
  phrase: string;
}

export interface WatchRuleInput {
  clinic?: string | null;
  metric: WatchMetric;
  direction: WatchDirection;
  threshold: number;
  phrase?: string;
}

export interface WatchFacts {
  labs: Pick<DentalLab, 'id' | 'name'>[];
  invoices: Invoice[];
  cases?: DentalCase[];
  qcInspections?: QcInspection[];
}

/** Rules persist with the app's other settings (SQLite `settings`, backed up). */
const SETTINGS_NAMESPACE = 'jarvis';
const SETTINGS_KEY = 'watch_rules';
const MAX_RULES = 12;

const METRIC_LABEL: Record<WatchMetric, string> = {
  balance: 'balance',
  unpaid_invoices: 'unpaid invoices',
  overdue_cases: 'overdue cases',
  qc_pass_rate: 'QC pass rate',
};

/** How a value for this metric reads aloud ("PKR 100,000", "5", "92.5%"). */
export const formatWatchValue = (metric: WatchMetric, value: number): string => {
  if (metric === 'balance') return `PKR ${Math.round(value).toLocaleString()}`;
  if (metric === 'qc_pass_rate') return `${value.toFixed(1)}%`;
  return `${Math.round(value)}`;
};

/** "Mir Dental balance above PKR 100,000". */
export const describeWatchRule = (
  rule: Pick<WatchRule, 'clinic' | 'metric' | 'direction' | 'threshold'>,
): string =>
  `${rule.clinic || 'all clinics'} ${METRIC_LABEL[rule.metric]} ${rule.direction} ${formatWatchValue(rule.metric, rule.threshold)}`;

/**
 * The session copy, used while the database is not open yet (boot, tests). The
 * persisted settings row is the source of truth whenever it can be read — a
 * cleared browser store must not drop somebody's alerts.
 */
let memory: WatchRule[] = [];

const isRule = (value: unknown): value is WatchRule => {
  const r = value as WatchRule | null;
  return !!r && typeof r === 'object'
    && typeof r.id === 'string'
    && WATCH_METRICS.includes(r.metric)
    && (r.direction === 'above' || r.direction === 'below')
    && Number.isFinite(Number(r.threshold));
};

/** Every stored rule. Reads the store each time, so a rule added by voice is live. */
export const loadWatchRules = (): WatchRule[] => {
  try {
    const stored = settingsRepo.get(SETTINGS_NAMESPACE, SETTINGS_KEY);
    if (Array.isArray(stored)) {
      const rules = stored.filter(isRule);
      memory = rules;
      return rules.slice();
    }
  } catch {
    /* the database is not open yet — the session copy is all we have */
  }
  return memory.slice();
};

const persist = (rules: WatchRule[]): void => {
  memory = rules;
  try {
    settingsRepo.set(SETTINGS_NAMESPACE, SETTINGS_KEY, rules);
  } catch {
    /* not persisted yet — the session copy still serves this run */
  }
};

/** Store a rule. The same condition twice is still one rule. */
export const addWatchRule = (input: WatchRuleInput): WatchRule => {
  const rule: WatchRule = {
    id: `watch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    clinic: (input.clinic || '').trim() || null,
    metric: input.metric,
    direction: input.direction,
    threshold: Number(input.threshold),
    phrase: (input.phrase || '').trim(),
  };
  const same = (r: WatchRule) =>
    r.metric === rule.metric
    && r.direction === rule.direction
    && r.threshold === rule.threshold
    && (r.clinic || '').toLowerCase() === (rule.clinic || '').toLowerCase();
  persist([...loadWatchRules().filter((r) => !same(r)), rule].slice(-MAX_RULES));
  return rule;
};

/** A rule by its id or by the words in its description; null when nothing matches. */
export const findWatchRule = (hint?: string): WatchRule | null => {
  const wanted = (hint || '').trim().toLowerCase();
  const rules = loadWatchRules();
  if (!rules.length) return null;
  if (!wanted) return rules[0];
  return rules.find((r) => r.id === hint)
    || rules.find((r) => describeWatchRule(r).toLowerCase().includes(wanted))
    || rules.find((r) => r.phrase.toLowerCase().includes(wanted))
    || null;
};

export const removeWatchRule = (hint?: string): WatchRule | null => {
  const hit = findWatchRule(hint);
  if (!hit) return null;
  persist(loadWatchRules().filter((r) => r.id !== hit.id));
  return hit;
};

/** Test-only: forget every rule. */
export const __resetWatchForTests = (): void => {
  memory = [];
  try {
    settingsRepo.set(SETTINGS_NAMESPACE, SETTINGS_KEY, []);
  } catch {
    /* nothing to clear */
  }
};

const clinicsInScope = (facts: WatchFacts, clinic: string | null): Pick<DentalLab, 'id' | 'name'>[] => {
  const labs = facts.labs || [];
  const wanted = (clinic || '').trim().toLowerCase();
  if (!wanted) return labs;
  return labs.filter((l) => String(l.name || '').toLowerCase() === wanted)
    .concat(labs.filter((l) => String(l.name || '').toLowerCase().includes(wanted)
      && String(l.name || '').toLowerCase() !== wanted));
};

/**
 * The number a rule is about, from the records on screen — or null when it
 * cannot be measured (unknown clinic, no inspections yet), in which case the
 * rule is silent rather than wrong.
 */
export const measureWatch = (
  rule: Pick<WatchRule, 'clinic' | 'metric'>,
  facts: WatchFacts,
  today: string = getTodayStr(),
): number | null => {
  const labs = clinicsInScope(facts, rule.clinic);
  if (rule.clinic && !labs.length) return null;
  const ids = new Set(labs.map((l) => l.id));
  const invoices = (facts.invoices || []).filter((i) => ids.has(i.lab_id));

  switch (rule.metric) {
    case 'balance':
      return invoices.reduce((sum, i) => sum + invoiceBalanceDue(i), 0);
    case 'unpaid_invoices':
      return invoices.filter((i) => invoiceBalanceDue(i) > 0.5).length;
    case 'overdue_cases':
      return (facts.cases || []).filter((c) => ids.has(c.lab_id)
        && !c.archived_at
        && c.status !== 'delivered'
        && c.status !== 'cancelled'
        && !!c.delivery_date
        && String(c.delivery_date) < today).length;
    case 'qc_pass_rate': {
      const labOf = new Map((facts.cases || []).map((c) => [c.id, c.lab_id]));
      const inspections = (facts.qcInspections || []).filter((i) => {
        const lab = labOf.get(i.case_id);
        return !!lab && ids.has(lab);
      });
      if (!inspections.length) return null;
      const passed = inspections.filter((i) => i.result === 'pass').length;
      return (passed / inspections.length) * 100;
    }
    default:
      return null;
  }
};

export interface WatchHit {
  rule: WatchRule;
  value: number;
  text: string;
}

/** Which rules are tripped, with what they currently read. */
export const evaluateWatchRules = (
  rules: WatchRule[],
  facts: WatchFacts,
  today: string = getTodayStr(),
): WatchHit[] => {
  const hits: WatchHit[] = [];
  for (const rule of rules || []) {
    const value = measureWatch(rule, facts, today);
    if (value === null) continue;
    const tripped = rule.direction === 'above' ? value >= rule.threshold : value <= rule.threshold;
    if (!tripped) continue;
    hits.push({
      rule,
      value,
      text: `${describeWatchRule(rule)} — now ${formatWatchValue(rule.metric, value)}.`,
    });
  }
  return hits;
};

export interface JarvisAnomaly {
  id: string;
  clinic: string | null;
  text: string;
}

const monthOf = (stamp?: string | null): string => String(stamp || '').slice(0, 7);

const previousMonth = (month: string): string => {
  const [year, monthNo] = month.split('-').map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(monthNo)) return month;
  const date = new Date(Date.UTC(year, monthNo - 2, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};

const BILLING_SWING_PCT = 40;
const BILLING_FLOOR_PKR = 20_000;
const QC_DROP_POINTS = 15;
const QC_MIN_INSPECTIONS = 4;

/**
 * Unusual moves this month: a clinic's billing swinging against last month, and
 * the QC pass rate dropping. Small samples and small money are ignored on
 * purpose — an "anomaly" nobody would act on is noise.
 */
export const detectAnomalies = (facts: WatchFacts, today: string = getTodayStr()): JarvisAnomaly[] => {
  const month = monthOf(today);
  const prev = previousMonth(month);
  const found: JarvisAnomaly[] = [];

  for (const lab of facts.labs || []) {
    const invoices = (facts.invoices || []).filter((i) => i.lab_id === lab.id);
    const billed = (m: string) => invoices
      .filter((i) => monthOf(i.issue_date || i.created_at) === m)
      .reduce((sum, i) => sum + (i.final_amount || i.amount || 0), 0);
    const thisMonth = billed(month);
    const lastMonth = billed(prev);
    if (lastMonth >= BILLING_FLOOR_PKR) {
      const change = ((thisMonth - lastMonth) / lastMonth) * 100;
      if (Math.abs(change) >= BILLING_SWING_PCT) {
        found.push({
          id: `billing-${lab.id}-${month}`,
          clinic: lab.name,
          text: `${lab.name} billing ${change > 0 ? 'jumped' : 'fell'} ${Math.abs(Math.round(change))}% this month — PKR ${Math.round(thisMonth).toLocaleString()} against PKR ${Math.round(lastMonth).toLocaleString()} last month.`,
        });
      }
    }
  }

  const labOf = new Map((facts.cases || []).map((c) => [c.id, c.lab_id]));
  for (const lab of facts.labs || []) {
    const inspections = (facts.qcInspections || []).filter((i) => labOf.get(i.case_id) === lab.id);
    const rate = (m: string): number | null => {
      const rows = inspections.filter((i) => monthOf(i.created_at) === m);
      if (rows.length < QC_MIN_INSPECTIONS) return null;
      return (rows.filter((i) => i.result === 'pass').length / rows.length) * 100;
    };
    const thisMonth = rate(month);
    const lastMonth = rate(prev);
    if (thisMonth === null || lastMonth === null) continue;
    const drop = lastMonth - thisMonth;
    if (drop >= QC_DROP_POINTS) {
      found.push({
        id: `qc-${lab.id}-${month}`,
        clinic: lab.name,
        text: `${lab.name} QC pass rate fell ${Math.round(drop)} points — ${thisMonth.toFixed(1)}% this month against ${lastMonth.toFixed(1)}% last month.`,
      });
    }
  }

  return found;
};

/**
 * The inbox rows a sweep should raise, one per tripped rule per day.
 *
 * Pure so the sweep itself can be tested: the caller prepends these through
 * `prependUniqueNotifications`, and the id (`rule + day`) is what makes a
 * second sweep on the same day a no-op rather than a duplicate alert.
 */
export const watchRuleNotifications = (
  rules: WatchRule[],
  facts: WatchFacts,
  today: string = getTodayStr(),
): AppNotification[] =>
  evaluateWatchRules(rules, facts, today).map((hit) => buildGenericNotification({
    type: 'escalation',
    title: `Watch: ${hit.rule.clinic || 'all clinics'}`,
    message: hit.text,
    lab_id: (facts.labs || []).find((l) => l.name === hit.rule.clinic)?.id,
    priority: 'normal',
  }, `notif-jarvis-watch-${hit.rule.id}-${today}`));

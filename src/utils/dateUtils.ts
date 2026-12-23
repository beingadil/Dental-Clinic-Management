/**
 * Date and time utilities for Dental Solutions LIMS & ERP
 *
 * EVERY stored business date comes from this module's helpers, and they all
 * read the OPERATOR'S LOCAL calendar day. The billing, ledger and audit tabs
 * default their window to `getTodayStr()`, so a stored date has to come from
 * the same clock.
 *
 * `new Date().toISOString()` must never be used for a stored date or
 * timestamp: it converts to UTC. In PKT (UTC+5) everything booked between
 * 00:00 and 05:00 local — the hours a clinic actually closes its books — was
 * stamped with *yesterday*, so freshly created invoices and payments silently
 * dropped out of the default Today filter and only appeared after the date
 * filter was cleared. SLA delivery dates were a day early for the same reason.
 */

/** Any Date rendered as a local `YYYY-MM-DD` day (never the UTC day). */
export const getDateStr = (d: Date = new Date()): string => {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const getTodayStr = (): string => getDateStr();

export const getDaysOffsetStr = (days: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return getDateStr(d);
};

/**
 * Local wall-clock stamp `YYYY-MM-DD HH:mm` — the shape stored on
 * `created_at` / `updated_at` / audit `timestamp`. Slicing 10 characters off
 * this yields the local business day, which is what every tab filters on.
 */
export const getNowStamp = (): string => {
  const d = new Date();
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${getDateStr(d)} ${hours}:${minutes}`;
};

/**
 * One real calendar day from stored text, or null when the text does not name
 * one.
 *
 * ISO text (`YYYY-MM-DD`, optionally with a time or zone) is validated by
 * round-tripping through Date: `2026-02-31` rolls over to 3 March, so the
 * rolled-over parts not matching the input is the proof it was impossible.
 *
 * A non-ISO legacy shape is read only when it starts with the year
 * (`2026/10/05`). `07-12-2026` and `12/07/2026` are ambiguous between
 * day-first and month-first - the app writes ISO, so a legacy value like that
 * cannot be resolved honestly, and guessing is exactly how 7 December became
 * 12 July.
 */
const parseDay = (value: string): { year: number; month: number; day: number } | null => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[ T])/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const probe = new Date(year, month - 1, day);
    if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) {
      return null;
    }
    return { year, month, day };
  }
  if (!/^\d{4}[\/.]\d{1,2}[\/.]\d{1,2}/.test(text)) return null;
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return null;
  const d = new Date(parsed);
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
};

export const formatDate = (dateStr?: string): string => {
  if (!dateStr) return 'N/A';
  const day = parseDay(dateStr);
  /* Unreadable text is shown as it was stored. A fabricated date is worse
     than an unformatted one: it reads as authoritative. */
  if (!day) return String(dateStr);
  return new Date(day.year, day.month - 1, day.day).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

export const formatTimeAgo = (dateStr?: string): string => {
  if (!dateStr) return '';
  try {
    const now = Date.now();
    const then = new Date(dateStr).getTime();
    if (isNaN(then)) return dateStr;
    const diffSec = Math.floor((now - then) / 1000);

    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 172800) return 'Yesterday';
    if (diffSec < 604800) return `${Math.floor(diffSec / 86400)}d ago`;
    return formatDate(dateStr);
  } catch {
    return dateStr;
  }
};

/**
 * The day a slip prints as "Received Date".
 *
 * `cases.received_date` (migration 019) is the operator's answer and is what
 * prints. Rows created before that migration have it NULL, and for those the
 * registration day IS the day the lab received the job — so `created_at` is
 * the honest fallback. Never `delivery_date`: that is a future promised date
 * and would silently mislabel a slip.
 */
export const receivedDateFor = (c: { received_date?: string | null; created_at?: string | null }): string => {
  const received = (c.received_date || '').trim();
  if (received) return received;
  return (c.created_at || '').slice(0, 10);
};

/**
 * The business day a posting belongs to.
 *
 * A case carries two days: the day the lab RECEIVED the job (an operator-entered
 * fact, and the day the work entered the books) and the day the row happened to
 * be keyed. Billing used the second one, so work received on 2 October and
 * entered a month later posted to November — in the invoice, the ledger and
 * the monthly statement at once.
 *
 * The received date wins whenever it is a real `YYYY-MM-DD`; anything else
 * falls back to the keying day, which is what a pre-019 case (no received date)
 * has always meant.
 */
export const businessDayFor = (
  receivedDate: string | null | undefined,
  fallback: string = getTodayStr(),
): string => {
  const day = String(receivedDate ?? '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : fallback;
};

/**
 * One comparable instant for every stored business date.
 *
 * Stored values come in two shapes: a local wall-clock stamp
 * `YYYY-MM-DD HH:mm` (`created_at`, audit `timestamp`) and a bare local day
 * `YYYY-MM-DD` (`payment_date`, adjustment `date`). `new Date('2026-10-05')`
 * reads a bare day as UTC midnight, which in PKT is 05:00 local - five hours
 * before a same-day `10:00` stamp - so a payment could sort BEFORE the invoice
 * it settles and print a negative running balance.
 *
 * Both shapes are read on the operator's local clock here, and a bare day is
 * placed at the CLOSE of its day: it names a posting day, not an instant, and
 * a posting dated that day must never undercut a timed event of the same day.
 * Values that carry an explicit zone (`Z`, `+05:00`) are already instants and
 * are parsed as such. Unparseable values return NaN; the caller decides the
 * fallback.
 */
export const businessTimestamp = (value?: string | null): number => {
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  const match = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (!match) {
    // Legacy shapes ("2026/10/05", RFC strings): keep the old Date reading
    // rather than dropping a row on a format we no longer write.
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? NaN : parsed;
  }
  const [, y, m, d, hh, mm, ss, zone] = match;
  const year = Number(y);
  const month = Number(m) - 1;
  const day = Number(d);
  if (month < 0 || month > 11 || day < 1 || day > 31) return NaN;
  if (hh !== undefined && (Number(hh) > 23 || Number(mm) > 59 || Number(ss ?? 0) > 59)) return NaN;
  // An explicit zone is an instant; Date.parse reads it exactly.
  if (zone) return Date.parse(text);
  if (hh === undefined) return new Date(year, month, day, 23, 59, 0, 0).getTime();
  return new Date(year, month, day, Number(hh), Number(mm), Number(ss ?? 0)).getTime();
};

/**
 * One stored timestamp in the canonical business format `YYYY-MM-DD HH:mm`.
 *
 * Values written before DATA-14 mixed this local wall-clock stamp with
 * `new Date().toISOString()` output in the same columns. Both name an instant,
 * but the ISO text sorts before every local stamp of the same day (space < T)
 * and its date part is a UTC day. This renders either shape on the operator's
 * local clock, so a column can be ordered and day-filtered as text. A value
 * that is already local passes through unchanged.
 */
export const normalizeTimestamp = (value?: string | null): string => {
  const text = String(value ?? '').trim();
  if (!text) return '';
  // No T, Z or numeric offset: already a local wall-clock stamp or a bare day.
  if (!/T|Z|[+-]\d{2}:?\d{2}$/i.test(text)) return text;
  const parsed = businessTimestamp(text);
  if (Number.isNaN(parsed)) return text;
  const d = new Date(parsed);
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${getDateStr(d)} ${hours}:${minutes}`;
};

/**
 * Whole calendar days from `baseDateStr` to `targetDateStr` (negative when the
 * target is in the past), or NaN when either date cannot be read.
 *
 * NaN is deliberate and load-bearing: callers compare this to 0 to decide
 * "late" / "on time". A fabricated number makes an unreadable delivery date
 * look on time; NaN at least never claims that, and a caller that wants to
 * treat "unknown" as risky can test for it.
 */
export const daysDiff = (targetDateStr: string, baseDateStr = getTodayStr()): number => {
  const target = parseDay(targetDateStr);
  const base = parseDay(baseDateStr);
  if (!target || !base) return NaN;
  // UTC midnights: the difference is exact whole days even across a DST change.
  const t = Date.UTC(target.year, target.month - 1, target.day);
  const b = Date.UTC(base.year, base.month - 1, base.day);
  return Math.round((t - b) / 86_400_000);
};

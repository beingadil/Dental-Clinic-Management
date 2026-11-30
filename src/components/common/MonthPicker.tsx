import React, { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * Enhanced MONTH picker — the month-grained sibling of `DatePickerSingle`.
 *
 * The commission statement is built from calendar months ("closings start"),
 * so its control holds `YYYY-MM`, not a day. A raw `<input type="month">` is a
 * different object in every browser: on Windows it opens a small spinner box,
 * on a Mac a text field, and neither can jump to a year. This opens one grid —
 * THIS month / LAST month chips, a year stepper and twelve month buttons — and
 * keeps a typed field at the bottom for anyone who would rather key it in.
 */

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const currentMonth = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
};

const shiftMonth = (month: string, delta: number): string => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, (m - 1) + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/** "Jun 2026" — short enough for a toolbar, unambiguous about the year. */
export const formatMonthShort = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return month;
  return `${SHORT[m - 1]} ${y}`;
};

const isValidMonth = (value: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

interface MonthPickerProps {
  label: string;
  /** `YYYY-MM`. */
  value: string;
  onChange: (month: string) => void;
  className?: string;
  /** Applied to the trigger so a form's `<label htmlFor>` points at it. */
  id?: string;
}

export const MonthPicker: React.FC<MonthPickerProps> = ({ label, value, onChange, className = '', id }) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewYear, setViewYear] = useState(() => Number(value.slice(0, 4)) || new Date().getFullYear());

  /* Anchor the visible year to the stored month each time it opens, so the grid
     never comes back on a year nobody was looking at. */
  useEffect(() => {
    if (open) setViewYear(Number(value.slice(0, 4)) || new Date().getFullYear());
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const pick = (month: string) => {
    if (!isValidMonth(month)) return;
    onChange(month);
    setOpen(false);
  };

  const selectedYear = Number(value.slice(0, 4));
  const selectedMonth = Number(value.slice(5, 7));

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        id={id}
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="ds-input inline-flex h-8 w-full items-center gap-2 pr-2 text-left text-xs font-semibold text-ds-ink cursor-pointer"
      >
        <CalendarDays className="h-3.5 w-3.5 shrink-0 text-ds-muted" aria-hidden />
        <span className="flex-1 tabular-nums">{formatMonthShort(value)}</span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ds-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={`${label} — choose month`}
          className="ds-popover absolute left-0 top-full z-[70] mt-1.5 w-[248px] space-y-2 p-2.5"
        >
          <div className="flex flex-wrap gap-1">
            {[
              { label: 'This month', month: currentMonth() },
              { label: 'Last month', month: shiftMonth(currentMonth(), -1) },
            ].map((quick) => (
              <button
                key={quick.label}
                type="button"
                onClick={() => pick(quick.month)}
                aria-pressed={value === quick.month}
                className={`rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide transition-colors cursor-pointer ${
                  value === quick.month
                    ? 'border-ds-ink bg-ds-ink text-ds-surface'
                    : 'border-transparent bg-ds-sunken text-ds-body hover:bg-ds-line'
                }`}
              >
                {quick.label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setViewYear((y) => y - 1)}
              aria-label="Previous year"
              className="rounded-md p-1 text-ds-muted hover:bg-ds-sunken hover:text-ds-ink cursor-pointer"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            </button>
            <span className="text-xs font-bold tabular-nums text-ds-ink">{viewYear}</span>
            <button
              type="button"
              onClick={() => setViewYear((y) => y + 1)}
              aria-label="Next year"
              className="rounded-md p-1 text-ds-muted hover:bg-ds-sunken hover:text-ds-ink cursor-pointer"
            >
              <ChevronRight className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1">
            {SHORT.map((name, index) => {
              const month = `${viewYear}-${String(index + 1).padStart(2, '0')}`;
              const isSelected = selectedYear === viewYear && selectedMonth === index + 1;
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => pick(month)}
                  aria-label={`${MONTHS[index]} ${viewYear}`}
                  aria-pressed={isSelected}
                  className={`h-7 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-ds-ink text-ds-surface'
                      : 'text-ds-body hover:bg-ds-sunken hover:text-ds-ink'
                  }`}
                >
                  {name}
                </button>
              );
            })}
          </div>

          {/* Keyed entry stays available — same escape hatch the single-date
              picker keeps, for anyone who would rather type than click. */}
          <input
            type="month"
            value={value}
            onChange={(event) => pick(event.target.value)}
            aria-label={`${label} value`}
            className="ds-input h-7 w-full text-[11px] tabular-nums"
          />
        </div>
      )}
    </div>
  );
};

export default MonthPicker;

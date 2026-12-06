import React from 'react';
import { Check } from 'lucide-react';
import { DocumentKind, PRINT_SECTIONS } from '../print/printRenderer';
import {
  accountDetailOf,
  applyAccountDetail,
  isAccountBalanceRow,
  type AccountDetail,
} from '../../services/printSections';

interface PrintSectionPickerProps {
  kind: DocumentKind;
  /** Section ids that are currently ON, in document order. */
  value: string[];
  onChange: (next: string[]) => void;
}

const LEVEL_LABEL: Record<AccountDetail, string> = {
  simple: 'Simple',
  standard: 'Standard',
  detailed: 'Detailed',
};

const LEVEL_HINT: Record<AccountDetail, string> = {
  simple: 'This document, paid, balance due.',
  standard: 'Adds the opening balance.',
  detailed: 'Adds advance, adjustments and net movement.',
};

/**
 * The single control for "what goes on this document". Used by the invoice
 * print dialog and by Settings → Print, both writing to the same stored list
 * (services/printSettings) so the paper output never disagrees with the setting.
 *
 * The account-summary rows are shown as ONE entry with a detail level, not as
 * seven checkboxes: a clinic reading its statement does not want to assemble
 * a ledger row by row. The rows stay the stored source of truth - choosing a
 * level rewrites them (services/printSections).
 */
export const PrintSectionPicker: React.FC<PrintSectionPickerProps> = ({
  kind,
  value,
  onChange,
}) => {
  const sections = PRINT_SECTIONS[kind];
  const accountRowIds = sections.filter((s) => isAccountBalanceRow(s.id)).map((s) => s.id);
  const detail = accountDetailOf(value);

  /** Persist in the document's natural order, never in click order. */
  const commit = (next: string[]) =>
    onChange(sections.map((s) => s.id).filter((sid) => next.includes(sid)));

  const toggle = (id: string) =>
    commit(value.includes(id) ? value.filter((s) => s !== id) : [...value, id]);

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
      {sections
        .filter((s) => !isAccountBalanceRow(s.id))
        .map((s) => {
          const isOn = value.includes(s.id);
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => toggle(s.id)}
              aria-pressed={isOn}
              className={`flex items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                isOn ? 'bg-indigo-50/70 border-indigo-200' : 'bg-white border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span
                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                  isOn ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300'
                }`}
              >
                {isOn && <Check className="h-3 w-3" />}
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-bold text-slate-800">{s.label}</span>
                <span className="block text-[10px] text-slate-500">{s.hint}</span>
              </span>
            </button>
          );
        })}

      {accountRowIds.length > 0 && (
        <div
          className={`rounded-xl border px-3 py-2 transition-colors ${
            detail ? 'bg-indigo-50/70 border-indigo-200' : 'bg-white border-slate-200'
          }`}
        >
          <button
            type="button"
            onClick={() => commit(applyAccountDetail(value, detail ? null : 'standard'))}
            aria-pressed={detail !== null}
            className="flex w-full items-start gap-2.5 text-left cursor-pointer"
          >
            <span
              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                detail ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300'
              }`}
            >
              {detail && <Check className="h-3 w-3" />}
            </span>
            <span className="min-w-0">
              <span className="block text-xs font-bold text-slate-800">Account summary</span>
              <span className="block text-[10px] text-slate-500">
                Balance brought forward, movements, closing
              </span>
            </span>
          </button>
          {detail && (
            <>
              <div className="mt-1.5 flex flex-wrap gap-1 pl-7" role="group" aria-label="Account summary detail">
                {(['simple', 'standard', 'detailed'] as const).map((level) => (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={detail === level}
                    onClick={() => commit(applyAccountDetail(value, level))}
                    className={`cursor-pointer rounded-md border px-2 py-0.5 text-[10px] font-bold transition-colors ${
                      detail === level
                        ? 'border-indigo-300 bg-white text-indigo-700'
                        : 'border-slate-200 bg-white/60 text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {LEVEL_LABEL[level]}
                  </button>
                ))}
              </div>
              <p className="mt-1 pl-7 text-[10px] text-slate-500">{LEVEL_HINT[detail]}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
};

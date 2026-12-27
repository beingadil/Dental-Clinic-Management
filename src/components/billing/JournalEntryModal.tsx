import React from 'react';
import { JournalEntry, JournalLine } from '../../types';
import { useAppBilling } from '../../context/AppContext';
import { formatPKR, isJournalBalanced } from '../../services/financeDomain';
import { Scale, FileText, Calendar, Building2, User, ShieldCheck, AlertTriangle } from 'lucide-react';
import { Modal, DataTable } from '../common/ui';

interface JournalEntryModalProps {
  isOpen: boolean;
  onClose: () => void;
  journal?: JournalEntry | null;
  referenceId?: string;
}

export const JournalEntryModal: React.FC<JournalEntryModalProps> = ({
  isOpen,
  onClose,
  journal: propJournal,
  referenceId
}) => {
  const { journalEntries } = useAppBilling();

  if (!isOpen) return null;

  const journal = propJournal || (referenceId ? journalEntries.find((j) => j.id === referenceId || j.journal_number === referenceId || j.reference_id === referenceId || j.reference_number === referenceId) : null);

  if (!journal) return null;

  const totalDebit = journal.lines.reduce((sum, l) => sum + (l.debit || 0), 0);
  const totalCredit = journal.lines.reduce((sum, l) => sum + (l.credit || 0), 0);

  // The banner must report what the lines actually say. A posting CAN be
  // wrong, and a hardcoded "Variance: PKR 0.00" beside an unbalanced entry is
  // the output telling an auditor the books are sound when they are not.
  //
  // The rule is financeDomain's own — the same one postJournal gates on — so
  // this screen cannot disagree with what the ledger was willing to accept.
  const balanced = isJournalBalanced(journal.lines);
  const variance = totalDebit - totalCredit;

  return (
    <Modal
      open
      onClose={onClose}
      label="Journal entry inspector"
      maxWidth="max-w-4xl xl:max-w-5xl"
      cardClassName="bill-surface"
      headerClassName="px-6 py-4"
      header={
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-brand-50 border border-brand-100 flex items-center justify-center text-brand-600">
            <Scale className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-base font-semibold text-slate-900 font-mono tracking-tight">
                {journal.journal_number}
              </h3>
              <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-brand-50 text-brand-700 border border-brand-200">
                {journal.event_type.replace('_', ' ').toUpperCase()}
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Double-Entry Accounting Record • Immutable Ledger Event
            </p>
          </div>
        </div>
      }
    >

        {/* Metadata Strip */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-100 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div>
            <span className="text-ink-muted flex items-center gap-1 mb-0.5">
              <Calendar className="w-3.5 h-3.5" /> Date
            </span>
            <span className="font-medium text-slate-700">{journal.date}</span>
          </div>
          <div>
            <span className="text-ink-muted flex items-center gap-1 mb-0.5">
              <FileText className="w-3.5 h-3.5" /> Reference
            </span>
            <span className="font-mono font-medium text-slate-800">{journal.reference_number}</span>
          </div>
          <div>
            <span className="text-ink-muted flex items-center gap-1 mb-0.5">
              <Building2 className="w-3.5 h-3.5" /> Account
            </span>
            <span className="font-medium text-slate-700 truncate block" title={journal.lab_name}>
              {journal.lab_name || 'System / General'}
            </span>
          </div>
          <div>
            <span className="text-ink-muted flex items-center gap-1 mb-0.5">
              <User className="w-3.5 h-3.5" /> Recorded By
            </span>
            <span className="font-medium text-slate-700">{journal.created_by}</span>
          </div>
        </div>

        {/* Description */}
        <div className="px-6 py-2.5 bg-indigo-50/30 border-b border-indigo-100/50 text-xs text-slate-600">
          <span className="font-medium text-slate-700">Narration:</span> {journal.description}
        </div>

        {/* Journal Lines Table */}
        <div className="p-6">
          <div className="rounded-lg border border-slate-200 overflow-hidden">
            {/* Shared primitive owns the header row, the row hover and the scroll
                wrapper; the card above stays here. The `font-mono` this table
                carried on its <tbody> moves onto the columns, and the totals
                row rides the primitive's `tfoot` slot so it stays inside the
                table and column-aligns with the lines above. */}
            <DataTable<JournalLine>
              data={journal.lines}
              rowKey={(line) => line.id}
              tfoot={
                /* One totals row, not a second table. `footer` cannot do this:
                   it lands after </table>, which forced the totals into a flex
                   row that laid its cells out independently of the columns, so
                   debit and credit drifted out of alignment with the lines. */
                <tr className="bg-slate-50 border-t-2 border-slate-200 font-mono font-semibold text-slate-900">
                  <td colSpan={2} className="px-3.5 py-2.5 text-right font-sans text-xs">
                    Entry Totals:
                  </td>
                  <td className="w-32 px-3.5 py-2.5 text-right text-indigo-700 font-bold">
                    {formatPKR(totalDebit).replace('PKR ', '')}
                  </td>
                  <td className="w-32 px-3.5 py-2.5 text-right text-indigo-700 font-bold">
                    {formatPKR(totalCredit).replace('PKR ', '')}
                  </td>
                </tr>
              }
              columns={[
                {
                  header: 'Account Code & Title',
                  className: 'px-3.5 py-2.5 font-mono',
                  render: (line) => (
                    <>
                      <div className="font-sans font-medium text-slate-800">
                        {line.account_name}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Acc: {line.account_code}
                      </div>
                    </>
                  ),
                },
                {
                  header: 'Type',
                  align: 'center',
                  className: 'px-3 py-2.5 font-mono w-24',
                  render: (line) => (
                    <span className={`inline-block px-1.5 py-0.5 rounded text-[11px] font-sans uppercase font-medium ${
                      line.account_type === 'asset'
                        ? 'bg-blue-50 text-blue-700'
                        : line.account_type === 'liability'
                        ? 'bg-amber-50 text-amber-700'
                        : line.account_type === 'revenue'
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-purple-50 text-purple-700'
                    }`}>
                      {line.account_type}
                    </span>
                  ),
                },
                {
                  header: 'Debit (PKR)',
                  align: 'right',
                  className: 'px-3.5 py-2.5 font-mono font-medium text-slate-900 w-32',
                  render: (line) => <>{line.debit > 0 ? formatPKR(line.debit).replace('PKR ', '') : '—'}</>,
                },
                {
                  header: 'Credit (PKR)',
                  align: 'right',
                  className: 'px-3.5 py-2.5 font-mono font-medium text-slate-900 w-32',
                  render: (line) => <>{line.credit > 0 ? formatPKR(line.credit).replace('PKR ', '') : '—'}</>,
                },
              ]}
            />
          </div>

          {/* Balance status banner — states the real difference, in whichever
              direction it falls, instead of asserting a balance it never
              checked. An unbalanced posting is a defect an auditor has to be
              able to see, so it also changes tone, not just the number. */}
          <div
            className={`mt-4 flex items-center justify-between gap-3 px-3 py-2 rounded-lg border text-xs ${
              balanced
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <div className="flex items-center gap-1.5">
              {balanced ? (
                <ShieldCheck className="w-4 h-4 shrink-0 text-ink-success" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0 text-ink-danger" />
              )}
              <span>
                Double-entry mathematical verification:{' '}
                <strong>
                  {balanced
                    ? 'Debits equal Credits'
                    : `Entry does not balance — ${
                        variance > 0 ? 'debits exceed credits' : 'credits exceed debits'
                      }`}
                </strong>
              </span>
            </div>
            <span className="font-mono font-semibold shrink-0">
              Variance: {formatPKR(Math.abs(variance))}
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <span>Created at {journal.created_at}</span>
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 font-medium transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
    </Modal>
  );
};

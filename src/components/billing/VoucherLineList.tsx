import React from 'react';
import { formatVoucherAmount, type ReceiptLineDirection } from '../../services/receiptVouchers';

export interface VoucherLineView {
  id: string;
  label: string;
  detail?: string;
  amount: number;
  direction: ReceiptLineDirection;
}

/**
 * The line-by-line breakdown of one voucher/receipt, shared by the voucher
 * list and the General Ledger so both expand to the SAME detail: which
 * invoice was adjusted by how much, and how much went to advance credit.
 */
export const VoucherLineList: React.FC<{ lines: VoucherLineView[]; className?: string }> = ({
  lines,
  className = '',
}) => (
  <ul className={`mt-1.5 space-y-1 rounded-md border border-slate-200 bg-slate-50/70 px-2 py-1.5 ${className}`}>
    {lines.map((line) => (
      <li key={line.id} className="flex items-baseline justify-between gap-3 text-[11px] leading-4">
        <span className="min-w-0 break-words">
          <span className="font-mono font-bold text-slate-800">{line.label}</span>
          {line.detail ? <span className="ml-1.5 text-[10px] text-slate-500">{line.detail}</span> : null}
        </span>
        <span
          className={`shrink-0 font-mono tabular-nums font-semibold ${
            line.direction === 'debit'
              ? 'text-rose-700'
              : line.direction === 'memo'
                ? 'text-slate-500'
                : 'text-emerald-700'
          }`}
        >
          {formatVoucherAmount(line.amount, line.direction)}
        </span>
      </li>
    ))}
  </ul>
);

import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { can } from '../../services/permissions';
import { PartnersTab } from '../billing/PartnersTab';
import { CommissionTab } from '../billing/CommissionTab';
import { Building2, HandCoins } from 'lucide-react';

/**
 * Partners & Commission — the ownership register and the payout statement.
 *
 * These two surfaces used to be sub-tabs inside the monthly statement, wedged
 * beside Archived Slips and the Daily Lab Report. They are not statements of
 * account: Partners records who owns which clinic, and Commission pays on the
 * money those clinics collect. Both belong under the payments side, so they
 * live here as their own module with a two-tab strip that has room to breathe.
 *
 * The two tabs are one workflow — a partner with no clinics earns nothing, and
 * a clinic with no partner is never payable — so Commission points back here
 * when the register is empty.
 */
export const PartnersCommissionView: React.FC = () => {
  const { user } = useApp();
  const [tab, setTab] = useState<'partners' | 'commission'>('partners');

  if (!can(user, 'reports:view')) {
    return (
      <div className="p-6 text-center text-slate-500 text-sm">
        <p className="font-semibold text-slate-700 mb-1">Insufficient permission</p>
        <p className="text-xs">Partners &amp; Commission is available to Super Admin and Audit Checker roles.</p>
      </div>
    );
  }

  const tabs = [
    { id: 'partners' as const, label: 'Partners', icon: Building2 },
    { id: 'commission' as const, label: 'Commission', icon: HandCoins },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 bg-white p-2 rounded-xl border border-slate-200 shadow-2xs sm:flex-row sm:items-center sm:justify-between">
        <div className="grid w-full grid-cols-2 items-center gap-1.5 bg-slate-100 p-1 rounded-xl sm:max-w-md">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              aria-pressed={tab === id}
              className={`flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                tab === id ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <p className="px-1 text-[11px] text-ds-muted">
          Who owns each clinic, and what their share of collected money comes to.
        </p>
      </div>

      {tab === 'partners' ? (
        <PartnersTab />
      ) : (
        <CommissionTab onOpenPartners={() => setTab('partners')} />
      )}
    </div>
  );
};

export default PartnersCommissionView;

import { useTransientFlag } from '../common/useTransient';
import React, { useState } from 'react';
import {
  loadPrintSettings,
  savePrintSettings,
  loadDocumentSections,
  loadInvoiceSectionsAdoptingSummary,
  saveDocumentSections,
  setInvoiceSummaryExcluded,
  setAccountRowExcluded,
  isAccountBalanceRow,
  PrintSettings,
} from '../../services/printSettings';
import { DocumentKind, PRINT_SECTIONS, DEFAULT_ENABLED } from '../print/printRenderer';
import { PrintSectionPicker } from '../common/PrintSectionPicker';
import { PreviewFrame } from '../common/ui';
import { GlassSelect } from '../common/ui/GlassSelect';
import { useApp } from '../../context/AppContext';
import {
  CheckCircle2,
  Printer,
} from 'lucide-react';

/** Draft settings → the on-screen sheet, so the preview moves with the form. */
const MARGIN_MM: Record<PrintSettings['margin'], number> = { narrow: 8, normal: 12, wide: 18 };
const FONT_SCALE: Record<PrintSettings['fontSize'], number> = { compact: 0.88, normal: 1, large: 1.12 };
const PAPER_ASPECT: Record<PrintSettings['paper'], string> = { a4: '210 / 297', letter: '8.5 / 11' };

/** TAB: PRINT & DOCUMENTS — extracted verbatim from SettingsView (P3 split). */
export const PrintTab: React.FC = () => {
  const { brandingSettings } = useApp();
  const [printSettingsForm, setPrintSettingsForm] = useState<PrintSettings>(() => loadPrintSettings());
  const [printSaved, flashPrintSaved] = useTransientFlag(3000);

  /* "What prints" per document kind — stored immediately (no Save needed), and
     read by the invoice dialog and batch printing, so paper always matches. */
  const [sectionKind, setSectionKind] = useState<DocumentKind>('invoice');
  const [docSections, setDocSections] = useState<Record<string, string[]>>(() => ({
    invoice: loadInvoiceSectionsAdoptingSummary(DEFAULT_ENABLED.invoice),
    job_slip: loadDocumentSections('job_slip', DEFAULT_ENABLED.job_slip),
    receipt: loadDocumentSections('receipt', DEFAULT_ENABLED.receipt),
    statement: loadDocumentSections('statement', DEFAULT_ENABLED.statement),
  }));

  const handleSectionsChange = (next: string[]) => {
    /* The invoice account summary has an adoption marker: an explicit off here
       has to be recorded, or the next invoice preview would add it back. */
    if (sectionKind === 'invoice') {
      const had = (docSections.invoice || []).some(isAccountBalanceRow);
      const has = next.some(isAccountBalanceRow);
      if (had && !has) setInvoiceSummaryExcluded(true);
      else if (has) setInvoiceSummaryExcluded(false);
    }
    /* Same deliberate-off marker the Print Invoices page writes: a user who
       unticks the advance row here must not get it adopted back on the paper
       just because a bank name exists. */
    if (sectionKind === 'statement') {
      const had = (docSections.statement || []).includes('advanceReceived');
      const has = next.includes('advanceReceived');
      if (had && !has) setAccountRowExcluded('statement', 'advanceReceived', true);
      else if (has) setAccountRowExcluded('statement', 'advanceReceived', false);
    }
    setDocSections((prev) => ({ ...prev, [sectionKind]: next }));
    saveDocumentSections(sectionKind, next);
  };

  const handleSavePrintSettings = (e: React.FormEvent) => {
    e.preventDefault();
    savePrintSettings(printSettingsForm);
    flashPrintSaved();
  };

  return (
    <div className="ms-panel p-6">
      <header className="set-tab-head">
        <span className="set-tab-icon">
          <Printer className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h2 className="set-tab-title">Print &amp; Documents</h2>
          <p className="set-tab-sub">
            Page layout and the section list for every printed invoice, job slip, receipt and statement. The invoice print dialog edits the same stored list.
          </p>
        </div>
      </header>

      <form onSubmit={handleSavePrintSettings} className="set-stack space-y-5">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Paper Size</label>
            <GlassSelect
              value={printSettingsForm.paper}
              onChange={(v) => setPrintSettingsForm((p) => ({ ...p, paper: v as PrintSettings['paper'] }))}
              ariaLabel="Paper size"
              className="w-full p-2.5 text-xs font-bold"
              options={[
                { value: 'a4', label: 'A4 (210 × 297 mm)' },
                { value: 'letter', label: 'US Letter (8.5 × 11 in)' },
              ]}
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Page Margins</label>
            <GlassSelect
              value={printSettingsForm.margin}
              onChange={(v) => setPrintSettingsForm((p) => ({ ...p, margin: v as PrintSettings['margin'] }))}
              ariaLabel="Page margins"
              className="w-full p-2.5 text-xs font-bold"
              options={[
                { value: 'narrow', label: 'Narrow (8 mm)' },
                { value: 'normal', label: 'Normal (12 mm)' },
                { value: 'wide', label: 'Wide (18 mm)' },
              ]}
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Text Size</label>
            <GlassSelect
              value={printSettingsForm.fontSize}
              onChange={(v) => setPrintSettingsForm((p) => ({ ...p, fontSize: v as PrintSettings['fontSize'] }))}
              ariaLabel="Text size"
              className="w-full p-2.5 text-xs font-bold"
              options={[
                { value: 'compact', label: 'Compact' },
                { value: 'normal', label: 'Normal' },
                { value: 'large', label: 'Large' },
              ]}
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Job Slip Style</label>
            <GlassSelect
              value={printSettingsForm.jobSlipStyle}
              onChange={(v) => setPrintSettingsForm((p) => ({ ...p, jobSlipStyle: v as PrintSettings['jobSlipStyle'] }))}
              ariaLabel="Job slip style"
              className="w-full p-2.5 text-xs font-bold"
              options={[
                { value: 'compact', label: 'Compact tag (100 × 95 mm, 6-up on A4)' },
                { value: 'full', label: 'Full-page lab card (A4)' },
              ]}
            />
          </div>
        </div>

        {/* D8 — labelled, live layout preview. Built from the draft settings
            rather than embedding the real print renderer: a `.print-area` inside
            Settings would satisfy `body:has(.print-area)` and hijack the print
            isolation the document dialogs depend on. */}
        <PreviewFrame
          label="Layout preview"
          artefact={sectionKind === 'job_slip' ? 'job_slip' : sectionKind}
          hint={`${printSettingsForm.paper === 'letter' ? 'US Letter' : 'A4'} · ${MARGIN_MM[printSettingsForm.margin]} mm margins · ${printSettingsForm.fontSize} text · ${docSections[sectionKind]?.length ?? 0} sections`}
          bodyClassName="p-4 bg-slate-100"
        >
          <div className="flex justify-center">
            <div
              className="bg-white shadow-md border border-slate-200 w-full max-w-[280px] overflow-hidden"
              style={{
                aspectRatio: PAPER_ASPECT[printSettingsForm.paper],
                fontSize: `${FONT_SCALE[printSettingsForm.fontSize]}rem`,
              }}
            >
              <div
                className="h-full flex flex-col"
                style={{ padding: `${MARGIN_MM[printSettingsForm.margin] / 2.6}%` }}
              >
                <div
                  className={`flex items-center gap-1.5 pb-1 border-b border-slate-200 ${
                    printSettingsForm.logoPosition === 'center'
                      ? 'flex-col text-center'
                      : printSettingsForm.logoPosition === 'right'
                      ? 'flex-row-reverse text-right'
                      : ''
                  }`}
                >
                  {printSettingsForm.showLogo && (
                    brandingSettings?.logoUrl ? (
                      <img src={brandingSettings.logoUrl} alt="" className="w-4 h-4 object-contain shrink-0" />
                    ) : (
                      <span className="w-4 h-4 rounded bg-brand-600 text-white text-[6px] font-bold flex items-center justify-center shrink-0">
                        {(brandingSettings?.appName || 'DS').slice(0, 2).toUpperCase()}
                      </span>
                    )
                  )}
                  <div className="min-w-0">
                    <p className="text-[8px] font-bold text-slate-900 leading-tight truncate">
                      {brandingSettings?.lab_name || brandingSettings?.appName || 'Dental Solutions'}
                    </p>
                    {brandingSettings?.tagline && (
                      <p className="text-[6px] text-ink-muted uppercase tracking-wide truncate">
                        {brandingSettings.tagline}
                      </p>
                    )}
                  </div>
                </div>

                <p className="text-[7px] font-bold tracking-widest text-slate-500 mt-1">
                  {sectionKind === 'job_slip' ? 'DENTAL LAB JOB SLIP'
                    : sectionKind === 'invoice' ? 'INVOICE'
                    : sectionKind === 'receipt' ? 'PAYMENT RECEIPT'
                    : 'ACCOUNT STATEMENT'}
                </p>

                <ul className="mt-1 space-y-0.5 flex-1 min-h-0 overflow-hidden">
                  {PRINT_SECTIONS[sectionKind]
                    .filter((section) => (docSections[sectionKind] || []).includes(section.id))
                    .map((section) => (
                      <li
                        key={section.id}
                        className="flex items-center gap-1 text-[6px] text-slate-600 leading-tight"
                      >
                        <span className="w-0.5 h-0.5 rounded-full bg-slate-400 shrink-0" />
                        <span className="truncate">{section.label}</span>
                      </li>
                    ))}
                  {(docSections[sectionKind] || []).length === 0 && (
                    <li className="text-[6px] text-ink-danger font-semibold">
                      Nothing selected — this document would print blank.
                    </li>
                  )}
                </ul>

                <p className="text-[5px] text-ink-muted border-t border-slate-100 pt-0.5 truncate">
                  {brandingSettings?.phone || brandingSettings?.email || brandingSettings?.address || ''}
                </p>
              </div>
            </div>
          </div>
          <p className="mt-3 text-[11px] text-slate-500">
            Structure, paper shape, margin and text scale as this document will lay out. Sections
            appear in printed order; the real output adds the live case, patient and pricing data.
          </p>
        </PreviewFrame>

        <div className="pt-4 border-t border-slate-100 space-y-4">
          <h3 className="set-section-title">Logo on Printed Documents</h3>
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={printSettingsForm.showLogo}
              onChange={(e) => setPrintSettingsForm((p) => ({ ...p, showLogo: e.target.checked }))}
              className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
            />
            <span className="text-xs font-bold text-slate-800">Print the lab logo on documents</span>
          </label>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Logo Position</label>
              <GlassSelect
                value={printSettingsForm.logoPosition}
                disabled={!printSettingsForm.showLogo}
                onChange={(v) => setPrintSettingsForm((p) => ({ ...p, logoPosition: v as PrintSettings['logoPosition'] }))}
                ariaLabel="Logo position"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'left', label: 'Left (letterhead style)' },
                  { value: 'center', label: 'Centered above name' },
                  { value: 'right', label: 'Right' },
                ]}
              />
            </div>
            <div className="flex items-end">
              <p className="text-[11px] text-slate-500">Upload or replace the logo itself in Branding &amp; Identity. Every invoice and job slip prints live from its own dialog.</p>
            </div>
            {printSettingsForm.logoPosition === 'right' && (
              <p className="md:col-span-2 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                Right placement mirrors the letterhead — logo right, contact block moves left.
              </p>
            )}
          </div>
        </div>

        <div className="pt-4 border-t border-slate-100 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="set-section-title">
              Document Content — What Prints
            </h3>
            <span className="text-[10px] font-semibold text-slate-500">Saved automatically</span>
          </div>
          <p className="text-[11px] text-slate-500">
            Choose the sections that appear on each document. These lists are the same ones the
            print dialogs use — unticking a section here removes it from every future printout.
          </p>

          <div className="flex flex-wrap gap-1.5">
            {(['invoice', 'job_slip', 'receipt', 'statement'] as DocumentKind[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setSectionKind(k)}
                className={`rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  sectionKind === k
                    ? 'bg-brand-600 text-white border-brand-600'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {k === 'job_slip' ? 'Job Slip' : k.charAt(0).toUpperCase() + k.slice(1)}
                <span className={sectionKind === k ? 'text-white/60' : 'text-ink-muted'}>
                  {' '}· {docSections[k]?.length ?? 0}/{PRINT_SECTIONS[k].length}
                </span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                saveDocumentSections(sectionKind, DEFAULT_ENABLED[sectionKind]);
                setDocSections((prev) => ({ ...prev, [sectionKind]: [...DEFAULT_ENABLED[sectionKind]] }));
                if (sectionKind === 'invoice') setInvoiceSummaryExcluded(false);
              }}
              className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-50 cursor-pointer"
            >
              Restore all
            </button>
          </div>

          <PrintSectionPicker
            kind={sectionKind}
            value={docSections[sectionKind] || []}
            onChange={handleSectionsChange}
          />
        </div>

        <div className="flex items-center gap-3 pt-2">
          <button
            type="submit"
            className="px-5 py-2.5 ds-glass-pill font-bold text-xs cursor-pointer"
          >
            Save Print Settings
          </button>
          {printSaved && (
            <span className="text-xs font-bold text-ink-success flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" /> Saved — applies to all documents
            </span>
          )}
        </div>
      </form>
    </div>
  );
};

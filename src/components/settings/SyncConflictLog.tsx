import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, RotateCcw } from 'lucide-react';
import { getDatabase } from '../../db';
import { syncArchiveRepo, type SyncArchiveRow } from '../../db/repos';
import { restoreSyncArchiveEntry } from '../../services/syncService';

/**
 * READ-ONLY Conflict Log for the sync archive.
 *
 * Every row a sync package overwrote (or could not write) is kept twice: the
 * losing version and the winning one. The log only displays them - the sole
 * action is "restore this version", which writes the archived row back through
 * the normal write path, so the change triggers record it as a fresh local
 * change and it propagates to the other laptop.
 */

type ArchiveVersion = Record<string, unknown> | null;

function parseVersion(raw: string | null): ArchiveVersion {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function displayValue(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

interface FieldRow {
  field: string;
  losing: string;
  winning: string;
  differs: boolean;
}

/** Every field either version has, differences first - that IS the conflict. */
function fieldRows(loser: ArchiveVersion, winner: ArchiveVersion): FieldRow[] {
  const fields = new Set([...Object.keys(loser ?? {}), ...Object.keys(winner ?? {})]);
  return [...fields]
    .map((field) => {
      const losing = displayValue(loser?.[field]);
      const winning = displayValue(winner?.[field]);
      return { field, losing, winning, differs: losing !== winning };
    })
    .sort((a, b) => Number(b.differs) - Number(a.differs) || a.field.localeCompare(b.field));
}

function loadEntries(): SyncArchiveRow[] {
  try {
    return syncArchiveRepo.all();
  } catch {
    // The database is not open yet (or this surface is rendered without one).
    return [];
  }
}

export const SyncConflictLog: React.FC = () => {
  const [entries, setEntries] = useState<SyncArchiveRow[]>(loadEntries);
  const [openId, setOpenId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const reload = () => setEntries(loadEntries());

  const restore = (entry: SyncArchiveRow) => {
    setBusyId(entry.id);
    setMessage(null);
    try {
      const outcome = restoreSyncArchiveEntry(getDatabase(), entry.id);
      setMessage({
        type: 'success',
        text:
          `${entry.table_name} ${entry.row_id} was restored ` +
          `(${outcome.outcome === 'inserted' ? 'row recreated' : 'row updated'}) as a normal change - ` +
          'it will sync to the other laptop.',
      });
      reload();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Could not restore this version.' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="space-y-3 border-t border-ds-line pt-5" aria-labelledby="conflict-log-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-ink-warning" />
          <h3 id="conflict-log-heading" className="text-xl font-black tracking-tight text-ds-ink">
            Conflict Log
          </h3>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-md border border-slate-200 bg-slate-100 text-slate-600">
            {entries.length}
          </span>
        </div>
        <p className="text-[11px] text-ds-muted">
          Both versions of every row a sync overwrote. Restoring writes the older version back as a normal change.
        </p>
      </div>

      {message && (
        <p
          role={message.type === 'error' ? 'alert' : 'status'}
          className={`p-3 rounded-xl border text-[11px] font-semibold flex items-start gap-2 ${
            message.type === 'error'
              ? 'bg-rose-50 border-rose-300 text-rose-900'
              : 'bg-emerald-50 border-emerald-300 text-emerald-900'
          }`}
        >
          {message.type === 'error' ? (
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          )}
          <span className="min-w-0 break-words">{message.text}</span>
        </p>
      )}

      {entries.length === 0 ? (
        <p className="p-3 rounded-xl border border-slate-200 bg-slate-50 text-[11px] text-slate-500">
          No conflicts recorded - every sync so far was clean.
        </p>
      ) : (
        <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
          {entries.map((entry) => {
            const loser = parseVersion(entry.loser_json);
            const winner = parseVersion(entry.winner_json);
            const fields = openId === entry.id ? fieldRows(loser, winner) : [];
            const open = openId === entry.id;
            return (
              <div key={entry.id} className="rounded-xl border border-slate-200 bg-white">
                <button
                  type="button"
                  onClick={() => setOpenId(open ? null : entry.id)}
                  aria-expanded={open}
                  className="w-full flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left cursor-pointer"
                >
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
                    aria-hidden
                  />
                  <span className="font-mono text-[11px] font-bold text-slate-800">{entry.table_name}</span>
                  <span className="font-mono text-[10px] text-slate-500 truncate max-w-[220px]" title={entry.row_id}>
                    {entry.row_id}
                  </span>
                  <span className="ml-auto text-[10px] text-slate-500">
                    <time dateTime={entry.at} title={entry.at}>
                      {new Date(entry.at).toLocaleString()}
                    </time>
                  </span>
                  <span className="text-[10px] font-mono text-slate-400" title={entry.origin_device}>
                    from {entry.origin_device.slice(0, 8)}
                  </span>
                </button>

                {open && (
                  <div className="border-t border-slate-100 px-3 py-2 space-y-2">
                    {!loser && (
                      <p className="text-[10px] font-semibold text-amber-700">
                        No archived row for this conflict (a delete tombstone, or a row that could not be written).
                      </p>
                    )}
                    {fields.length === 0 ? (
                      <p className="text-[10px] text-slate-500">The two versions are identical.</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-[10px]">
                          <thead>
                            <tr className="text-left text-slate-500">
                              <th className="py-1 pr-2 font-bold uppercase tracking-wide">Field</th>
                              <th className="py-1 pr-2 font-bold uppercase tracking-wide">Losing version</th>
                              <th className="py-1 font-bold uppercase tracking-wide">Winning version (current)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {fields.map((row) => (
                              <tr key={row.field} className={row.differs ? 'bg-amber-50/70' : ''}>
                                <td className="py-0.5 pr-2 align-top font-mono font-semibold text-slate-600">
                                  {row.field}
                                </td>
                                <td className="py-0.5 pr-2 align-top font-mono text-slate-700 break-all">
                                  {row.losing}
                                </td>
                                <td className="py-0.5 align-top font-mono text-slate-700 break-all">{row.winning}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[10px] text-slate-500">
                        Origin device: <span className="font-mono">{entry.origin_device}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => restore(entry)}
                        disabled={busyId === entry.id || !loser}
                        title={loser ? 'Write this version back as a normal change' : 'There is no archived row to restore'}
                        className="px-3 py-1.5 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-lg text-[11px] flex items-center gap-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {busyId === entry.id ? 'Restoring…' : 'Restore this version'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

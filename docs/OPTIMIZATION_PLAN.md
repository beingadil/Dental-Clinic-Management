# Optimization Plan

- **Date:** 2026-12-19
- **Re-scoped:** 2026-12-21 after merging `origin/master` (v2.47.0)
- **Scope:** whole application + backup pipeline
- **Rule:** measure first, then change. No optimization lands without a before/after number or an operation-count guard.
- **Related:** `.planning/audits/2026-12-07/MASTER-REMEDIATION-PLAN.md`, `docs/REMOTE_SYNC_PLAN.md`, `docs/PERF-JOURNAL.md`

## 0. Re-scope after the merge (2026-12-21)

The other laptop shipped a large part of O2/O3 before this plan could run:

| Shipped upstream | Commit |
|---|---|
| Raw binary DB transfer over IPC (base64 fallback) | `738c099` |
| Gzip backup payloads, raw snapshot bytes in IndexedDB, longer save debounce | `c06de71` |
| Incremental sync row apply + skip unchanged leaf tables | `ee447ed`, `d367dbe` |
| Skip the redundant boot-time full rewrite, defer housekeeping | `09b8e07` |
| Reuse the sealed snapshot + sql.js module across locked boot and unlock | `6d794dc` |
| Freelist compaction before packing | `9ec8e7b` |

Still worth doing (see the measured baseline below):
- **O1 render/state** - untouched upstream (memoize/split AppContext, deferred filters).
- **O5 bundle/startup** - lazy-load pdf/xlsx/charts/odontogram, split per view.
- **O3 remainder** - verify what already exists, then content-hash dedupe, verify-before-prune, tiered retention, resumable upload.
- **Sync hot spot** - `syncCore` runs `realignSequences` (nine full table scans) plus an `app_meta` collision write on every autosave; gate both on an actual collision.
- **Attachments off SQLite** - the real lever for backup and snapshot size (audit `CASE-15`).
- **O4 memory** - one `process.memoryUsage` row around save/restore.


## 1. Baseline (measured today)

`tests/perf/ledgerScale.test.ts` with 1,500 invoices / ~3,000 payments / 3 clinics:

| Operation | Time | Notes |
|---|---|---|
| `buildLedgerEntries` (all) | 52.7 ms | 3,900 entries |
| `buildMonthlyStatements` | 36.3 ms | 9 month blocks |
| `buildLedgerEntries` (one clinic) | 10.8 ms | 1,300 entries |

These are healthy. The known costly paths are elsewhere and are listed below with how to
measure each one. The recent history already contains three perf waves
(`6f985d8`, `858673e`, `d2ad13a`) so the cheap wins in the render and DB layers may
already be gone; the remaining ones need a profile, not a guess.

## 2. Measurement harness (do this first)

1. Extend `tests/perf/` with:
   - a synthetic **database** fixture (50 MB-ish sealed snapshot) for boot/save/restore timings;
   - a **query-count** guard (wrap the engine and count statements) for boot hydration and sync;
   - a **serialized-size** guard for the IndexedDB snapshot and the backup package.
2. Add timing logs (not wall-clock assertions) to: boot to ready, one collection sync, one full save, one scheduled backup, one cloud upload, one restore.
3. Keep a `docs/PERF-JOURNAL.md` with the number before/after each change. A change without a
   number is reverted.
4. For React work use the Profiler (commit counts + render time per component), not intuition.

## 3. Workstreams, in payoff order

### O1 · Render & state (frontend)
- Memoize the AppContext value (audit `SHELL-07`) and split it into stable slices so a case edit
  does not re-render every consumer. Measure commits per common action.
- Replace ad-hoc recomputation in render with memoized selectors; the audit's `I-06` class.
- Virtualize the long lists that are not yet virtualized (check GeneralLedger first - it has a
  virtualization test already).
- Defer filter-driven work with `useDeferredValue`/transitions on the heavy views.
- Budget: no action causes more than N commits in the Profiler; record N.

### O2 · Persistence & IPC
- `db_save_bytes` receives the whole database as **base64** on every save: +33% bytes and two
  extra copies. Move to raw bytes / Tauri channel or stream. Measure peak RSS and save time on
  a 50 MB DB.
- The IndexedDB snapshot stores encoded text. Store binary (`Uint8Array`) and skip re-encoding
  when the payload hash is unchanged.
- Verify the sync rebuild really skips unchanged collections (`6f985d8`) and count queries per
  save.
- Budget: save under 100 ms for 50 MB, peak memory under 2.5x DB size.

### O3 · Backup optimization (explicit request)
Current shape: whole-file copy (`db_backup_file`) on a schedule, rotation + pins, sealed cloud
upload on close/daily, safety snapshot before migrations/restores.

1. **Compress** before storing/uploading (`fflate` is already a dependency; Rust `flate2`/`zstd`
   if done backend). SQLite snapshots compress very well; measure the ratio on a real DB.
2. **Skip identical backups:** hash the snapshot; if the last backup has the same hash, do not
   write/upload again (but still record the healthy check).
3. **Verify before prune:** open the copy read-only, `quick_check`, compare page count; only
   then delete older rotation files. Never prune pre-migration or pinned copies.
4. **Retention tiers:** keep N hourly / N daily / N weekly / N monthly, plus pins. Today it is a
   flat rotation.
5. **Don't block close:** upload in the background with a resumable/chunked transfer; a slow
   network must not delay shutdown or lose the local copy.
6. **Cloud dedupe:** object key by content hash; skip re-upload of an unchanged backup.
7. **Shrink the source:** attachments are base64 inside SQLite (audit `CASE-15`). Moving blobs
   to disk shrinks the DB, every save, every snapshot and every upload. Highest structural win.
8. **Restore speed:** measure a full restore + reload; keep the safety snapshot path fast and
   verified.
- Budget: backup package < 40% of raw DB size after compression; scheduled backup adds < 2 s
  of blocking work; cloud upload never blocks the UI thread.

### O4 · Memory
- Peak memory during save/restore/import is roughly engine bytes + encoded copy + IPC copy.
  Stream or reuse buffers. Measure with `process.memoryUsage` in the Node harness.
- Attachments dominate DB size today; O3 item 7 helps here too.

### O5 · Bundle & startup
- Code-split per view and lazy-load `pdf`, `xlsx`, `recharts` (they are the heavy imports).
- Check the built bundle for duplicate libraries.
- Fonts: subset instead of shipping every weight.

### O6 · Database growth
- Audit retention, notification table growth (`08-016`), `VACUUM`/`PRAGMA optimize` policy,
  attachment blobs on disk.

## 4. Execution waves

| Wave | Content | Owners |
|---|---|---|
| O0 | measurement harness + baseline journal | 1 agent |
| O1 | render/state | 1-2 agents (AppContext owner serialized) |
| O2 | persistence/IPC | 1 agent (persistence + Rust) |
| O3 | backup pipeline | 1-2 agents (backup service, scheduler, Rust copy) |
| O4 | memory + bundle | 1-2 agents |
| O5 | DB growth | 1 agent |

Optimization runs after the remaining correctness waves. Each optimization wave ends with the
full gate (JS suite, Rust, tsc) and a journal entry.

## 5. Non-goals

- No rewrite of sql.js/IndexedDB as part of optimization (that is the remote-sync track).
- No caching that can serve stale money or stale permissions.
- No "optimization" that removes a safety check, fsync or backup.

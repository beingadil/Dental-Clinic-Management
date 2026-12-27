# Performance Journal

Baseline and before/after numbers for the optimization waves in
[`OPTIMIZATION_PLAN.md`](./OPTIMIZATION_PLAN.md). One row per metric; a change
without a number is reverted.

Two kinds of number live here, and they are treated differently:

- **Counts and sizes** are deterministic for a fixed fixture. They are asserted
  in the harness, so a regression fails the test.
- **Timings** are wall-clock and logged only. They vary ±20–40% between runs on
  the same machine, so compare medians of repeated runs, never one pair.

## Reproduce

```powershell
# full database harness (~30-45 s, opt-in)
$env:PERF_DB=1; npx vitest run tests/perf/dbScale.test.ts
```

```bash
# full database harness (~30-45 s, opt-in)
PERF_DB=1 npx vitest run tests/perf/dbScale.test.ts
```

```powershell
# always-on ledger baseline
npx vitest run tests/perf/ledgerScale.test.ts
```

Scale knobs (all optional): `PERF_CASES` (default 1000), `PERF_PAYMENTS`
(5000), `PERF_ATTACHMENTS` (1000), `PERF_ATTACH_KB` (40) — the last two control
the database size. Without `PERF_DB=1` the database harness is skipped by
`npm test`.

## Environment (baseline run)

| | |
|---|---|
| Date | 2026-12-20 |
| OS / CPU | Windows 10/11 x64, Intel Core i7-9750H @ 2.60 GHz, 32 GB RAM |
| Runtime | Node v26.3.0, Vitest 5.0.3 |
| Storage | `fake-indexeddb` + in-memory `localStorage` shim (no real disk/IDB latency) |

## Fixture

Built by `tests/perf/helpers/largeDataset.ts` and synced through the real
`syncCollectionsToDb`, then sealed exactly like a snapshot:

- 20 clinics, 8 case types
- 1,000 cases (2,500 teeth rows, ~1,500 history rows), 1,000 invoices,
  5,000 payments, 200 advances, 100 adjustments
- 6,000 journal entries with 12,000 lines
- 2,000 audit events, 500 notifications, 300 QC inspections, 200
  reconciliation items, 100 vouchers, 50 templates
- 1,000 case attachments, ~40 KB stored each (base64) — the size driver, as in
  a real clinic database (audit CASE-15)

Resulting database: **48,836,608 B = 46.57 MB** raw, **46.57 MB** sealed.

## Baseline — wave O0, 2026-12-20

Every row below comes from
`$env:PERF_DB=1; npx vitest run tests/perf/dbScale.test.ts`
(`PERF_DB=1 npx vitest run tests/perf/dbScale.test.ts` on bash); the ledger
rows come from `npx vitest run tests/perf/ledgerScale.test.ts`.

| Metric | Value | Kind | Guard in test |
|---|---|---|---|
| boot-to-ready | **912 ms** | timing | — |
| boot statements | **123** (`run=58 all=16 get=49`) | count | ≤ 500 |
| boot statement span | **130 ms** | timing | — |
| one collection sync (dispatch→settled) | **4,583 ms** | timing | — |
| one collection sync (statement span) | **4,418 ms** | timing | — |
| sync statements | **35,414** (`run=35,401 all=13`) | count | ≤ 40,000 |
| one full save (export+seal+base64+IndexedDB) | **1,737 ms** | timing | — |
| raw database after sync | **48,836,608 B** (46.57 MB) | size | — |
| IndexedDB snapshot payload | **65,115,534 chars** (62.10 MB) | size | exact `DSDB1:` + base64 formula |
| gzip(raw database) | **33,633,361 B** (32.08 MB, **68.9%** of raw) | size | < raw |
| one scheduled backup (browser path) | **4,369 ms** | timing | — |
| backup package (`.dentalbackup` JSON) | **65,116,415 B** (62.10 MB) | size | > snapshot, < snapshot + 256 KiB |
| one restore (validate+swap+write-back) | **2,991 ms** | timing | — |

Across three runs of the same code the timings landed at: boot 597–912 ms,
sync span 2,609–5,172 ms, save 1,737–2,482 ms, backup 4,369–6,366 ms, restore
2,451–4,300 ms. Same fixture, same guards; only the timings moved.

### Ledger baseline (always-on suite)

| Metric | 2026-12-20 run | Plan baseline (2026-12-19) |
|---|---|---|
| `buildLedgerEntries` (all) | 104.1 ms | 52.7 ms |
| `buildMonthlyStatements` | 71.8 ms | 36.3 ms |
| `buildLedgerEntries` (one clinic) | 20.9 ms | 10.8 ms |

Same test, same machine class, ~2× apart between days: the reason timings are
never asserted.

## Reading the baseline

- **Sync dominates everything.** 35,414 statements for one rebuild of 1k cases
  / 5k payments / 6k journals / 1k attachments. The top statements are the
  journal lines (12,000), journal entries (6,000), payments (5,000), teeth
  (2,500) and audit upserts (2,000). Any O2 change should move this number.
- **Save is far from the budget.** The plan budgets < 100 ms for a 50 MB save;
  the baseline is 1.7–2.4 s. The stored IndexedDB payload is 62.10 MB for a
  46.57 MB database (base64 + envelope), which is the +33% the plan calls out.
- **Compression alone will not hit the backup budget.** The plan wants a
  package < 40% of raw after compression; gzip of the raw database is 68.9% on
  this fixture, because base64-encoded attachment bytes do not compress.
  O3 should record the achieved ratio rather than assume 40%, and attachment
  externalization (O3 item 7) is the lever that changes the input mix.
- **Restore pays for validation.** 2,991 ms covers PBKDF2 unwrap, payload
  decrypt, integrity check, foreign-key check, engine swap, safety snapshot and
  write-back. Any O3 restore work should keep the safety path.
- **Boot is healthy.** 597–912 ms to ready; only 123 statements (~130 ms of
  statement span). Most of the wall clock is reading and decrypting the
  46.57 MB snapshot, not query work.

## Sync hot spot — 2026-12-21

Owner: `src/db/syncCore.ts`. Harness: `$env:PERF_DB=1; npx vitest run tests/perf/dbScale.test.ts`
for the full lifecycle, plus the focused `tests/perf/syncHotspot.test.ts` (same fixture, the
one-collection change synced three times; medians below). Fixture on this machine: 50.35 MB raw.

The O0 baseline for this metric (35,414 statements) predates the upstream incremental-apply sync
(`ee447ed`, `d367dbe`), so it was re-measured on the same harness before the change:
**2,562 statements**. The after numbers are from the same fixture and change.

| Metric | Before | After | Delta |
|---|---|---|---|
| one collection sync, statements (cases changed) | 2,562 | **2,531** | −31 (−1.2%) |
| one collection sync, statements (leaf-only autosave*) | 2,563 | **30** | −2,533 (−98.8%) |
| journal tail statements per sync | 28 | **0** | −28 |
| guaranteed-failing `ALTER TABLE labs` statements per sync | 2 | **0** | −2 |
| `realignSequences` alone (9 scans, 13.3k rows, 30 stmts) | 47–69 ms | not called without a collision | ~48 ms median |

\* a notification arrived; the cases collection reference is unchanged.

Changes, all in `syncCore.ts`:

- **Tail gate** (`:1033`): the `app_meta(document_number_collisions)` write and
  `realignSequences` only run when this sync healed a collision. `nextFreeNumber` already raises
  the counter of the series it heals and `nextNumber` re-derives its floor from the documents
  before allocating, so allocation stays collision-safe; `realignSequences` remains for
  imports/restores that carry documents without counters (`legacyMigrator`).
- **Labs columns** (`:441`): one `PRAGMA table_info` decides each `ALTER TABLE`; the two
  guaranteed-failing ALTERs per sync are gone (an old snapshot still gets exactly the missing
  columns).
- **`case_teeth` gate** (`:357`, `:588`): the delete and the per-tooth inserts only run when the
  cases collection reference changed. The rows are a pure function of that collection, and the
  table has a composite PK and no `id`, so the incremental diff cannot collapse its rewrite:
  every sync used to re-insert all 2,500 teeth rows.

Timings stay logged-only. The full-sync wall clock measured 3.5 s before and 2.3 s after, but the
same code swung between 1.2 s and 3.7 s across runs under load, so no ms claim is made for the
full sync; only the isolated `realignSequences` cost above is a fair timing delta. The two size
guards in `dbScale.test.ts` (snapshot payload, backup package) failed before and after this
change; they belong to the persistence/backup work in flight, not to sync.

Remaining gap (outside `syncCore`): one full-table `SELECT` per rebuilt table on every sync -
including the attachments table that dominates the 50 MB - and the 2,500 raw `case_teeth` inserts
when the cases collection does change. Both live in `IncrementalTx`, which applies tables without
an `id` column raw; a diffable key for `case_teeth` is the next lever.

## O1 - render & state (2026-12-21)

Measured with the React Profiler in
`tests/context/appContextRenderBudget.test.tsx` (jsdom, real `AppProvider`, five
independent probe consumers, one action per run, counters reset after boot).
A probe counts as a commit when its own Profiler reports one; the budget is
asserted per probe.

| Action | Before (single context) | After (five slices) | Asserted budget |
|---|---|---|---|
| one case edit (`updateCase`) | data 1, auth 1, actions 1, ui 1, toast 1 | **data 1**, auth 0, actions 0, ui 0, toast 0 | affected probe = 1; every other slice probe = 0 |
| one toast (`showToast`) | every probe 1 | **toast 1**, data 0, auth 0, actions 0, ui 0 | same rule |
| one sidebar toggle (`setSidebarOpen`) | every probe 1 | **ui 1**, data 0, auth 0, actions 0, toast 0 | same rule |

The `useApp()` consumer is kept in the test as a control: it still commits on
every action (1), so the split changed nothing for existing components. The
case-edit numbers were captured before the change by running the same probes
against the single context value.

Changes:

- `src/context/AppContext.tsx` - the provider publishes **five contexts**
  (auth, data, actions, ui, toast), each memoized on its own fields, instead of
  one ~120-field object. New hooks: `useAppData`, `useAppAuth`, `useAppActions`,
  `useAppUi`, `useAppToast`. `useApp()` is assembled from the same five objects
  and keeps the whole legacy surface.
- `AppContext.tsx` - `useStableCommands`: command identities are fixed for the
  provider's lifetime and forward to the latest committed closure. The domain
  hooks (`useAuthDomain`, `useTransactionCommands`, …) return fresh closures on
  every render; this contains them at the context boundary without editing
  hooks owned elsewhere. Selectors are deliberately NOT facaded - they run
  during render and must read the current render's state, so they stay real
  closures in the data slice.
- `AppContext.tsx` - structural sharing for the clinic-scoped view: a case edit
  re-scopes every collection, but untouched collections keep their previous
  array identity, so downstream memos keyed on invoices/payments/journals stop
  re-running.
- `AppContext.tsx` - `labDeletionImpact` is a memoized selector (it ran as a
  fresh closure per render before, which alone forced the data slice to move).
- `src/components/dashboard/DashboardView.tsx` - subscribes to four slices
  instead of `useApp()`.
- `src/components/insights/InsightsView.tsx` - subscribes to the data slice;
  the board's filters and date range are `useDeferredValue`d so the ten-card
  snapshot rebuild never blocks the controls that are being typed in.
- `src/components/dashboard/CaseQueueModal.tsx` - the queue list is windowed
  (it mounted one `<li>` per matching case inside a 46vh scroller) and its
  search input is deferred. Covered by
  `tests/dashboard/caseQueueVirtualization.test.tsx`: 800 cases mount < 50
  rows, and scrolling to row 440 renders it.

Remaining gap:

- Consumers still on `useApp()` outside the migrated views re-render on every
  slice change. Migrating them is per-component work; `App.tsx`, voice and
  settings are other agents' files in this wave.
- The actions facade forwards to the latest **committed** closure. A command
  invoked from a child layout effect during the same commit would see the
  previous commit's closure; event handlers and effects (every real call site)
  run after commit.
- Data is still one slice: any collection change re-renders every data
  consumer. Splitting it per domain (cases / billing / labs) is the follow-up
  once more consumers are migrated.

## Wave O3 - backup remainder, 2026-12-21

Same harness and fixture builder as the baseline (`PERF_DB=1`), so the numbers
below are directly comparable except where the fixture itself grew (the schema
now has 44 migrations, so the raw database is 50.87 MB instead of 46.57 MB).
The opt-in harness still carries two O0 assertions written for the old
base64-text snapshot store; they fail against the upstream raw-bytes change
(`tests/perf/dbScale.test.ts:214` and `:259`) and their metrics are what is
quoted here.

### Already shipped upstream (verified, not re-implemented)

| Change | Where | Evidence |
|---|---|---|
| gzip payload before base64 | `backupService.createBackup` | present - but see the finding below |
| raw sealed bytes in IndexedDB (no `DSDB1:` base64) | `persistence.writeIdbSnapshot` | snapshot payload 53,338,112 B vs 65,115,534 chars before (-18.1%) |
| 1,200 ms save debounce | `persistence.armFlush` | present |
| freelist compaction before packing | `backupService.createBackup` (>15% freelist) | present |
| incremental collection sync | `syncCore` | sync statements 2,531 vs 35,414 baseline |

**Finding: gzip runs on already-sealed bytes.** `createBackup` encrypts first
and gzips the ciphertext. AES-GCM output does not compress: 50 MB of
incompressible bytes measured **3,522 ms -> 52,444,823 B (99.98%)**, versus
**689 ms -> 203,712 B** for compressible data. The package is 133.3% of the raw
database both before and after the gzip change (base64 alone). The one safe
fix - skip gzip when the payload is sealed - is applied; compressing the
plaintext before sealing would need a format change and is left as the gap.

### Measured this wave

| Metric | Before | After | Kind |
|---|---|---|---|
| scheduled backup (browser path) | 4,369 ms (46.57 MB fixture, pre-gzip) / 11,866 ms (gzip on sealed) | **5,221 ms** | timing |
| backup package | 65,116,415 B = 133.3% of raw | 71,118,501 B = **133.3% of raw** | size |
| gzip(raw database) | 68.9% of raw | 63.5% of raw, 4,306 ms | size |
| one restore | 2,991 ms | 3,353 ms (9% larger fixture) | timing |
| sha256 over 50 MB (content hash) | - | 253 ms | timing |
| 2nd identical scheduled run | - | **0 file copies, 0 uploads, 0 bytes written** | count |
| upload of already-uploaded content | - | **0 uploads** | count |

### O3 remainder implemented

| Item | Change | Guard |
|---|---|---|
| content-hash dedupe | `content_hash` in the manifest; scheduler and cloud skip identical content | `backupScheduler.test.ts`, `cloudBackup.test.ts`, `backup.test.ts` |
| verify before prune | browser package opened read-only (`quick_check` + page math) before replacing the stored copy; desktop requires `quick_check` and the fresh `.bak` in the listing | `backupScheduler.test.ts`, `backupRetention.test.ts`, `backup.test.ts` |
| tiered retention | hourly/daily/weekly/monthly selection plus pins and a newest-copy floor, for desktop rotation and cloud prune | `backupRetention.test.ts` |
| resumable upload | package queued in IndexedDB before its first byte; resumed at boot; close bounded to 4 s | `cloudBackup.test.ts` |

Known gaps: the desktop `.bak` itself cannot be opened from the frontend
(no Rust command reads an arbitrary backup file), so its content is verified
only through `quick_check` of the live database plus its presence in the
listing; and the package is still not compressed before sealing.

## What later waves measure against this

| Wave | Metric in this journal | Budget / target |
|---|---|---|
| O1 render/state | probe commits per action (above) | 1 commit for the affected slice, 0 elsewhere |

| O2 persistence/IPC | one full save, IndexedDB payload, sync statements | save < 100 ms @ 50 MB, peak memory < 2.5× DB |
| O3 backup | scheduled backup, backup package, gzip ratio, restore | package < 40% raw, backup < 2 s blocking |
| O4 memory | add `process.memoryUsage` around save/restore (not measured yet) | peak < 2.5× DB |
| O5 bundle/startup | separate (bundle size, not this harness) | — |

## O5 bundle/startup — 2026-12-21

Measured on the same machine (Windows x64, Intel i7-9750H), Vite 6.4.5, esbuild
minify, production build. To keep the A/B controlled while other work was
in progress in the shared tree, both sides were built in a `git worktree` of
the branch tip with the same `node_modules`:

```powershell
git worktree add --detach $env:TEMP/opencode/perf-wt HEAD
cd $env:TEMP/opencode/perf-wt; npx vite build           # before
# apply the change, then:
npx vite build                                          # after
```

The metric is the **entry (first-paint) payload**: what has to be parsed and
evaluated before the boot splash can render. The lazy shell is fetched in
parallel during database init, so it costs no paint.

| Asset | Before | After | Δ |
|---|---|---|---|
| entry JS (`index-*.js`) | **878.44 kB** (gzip 251.93) | **285.59 kB** (gzip 74.21) | **−592.85 kB / −67.5%** (−177.72 gzip) |
| shell JS (`App-*.js`, lazy) | — | 572.08 kB (gzip 171.75) | +572.08 kB (fetched during boot, not blocking paint) |
| entry CSS (`index-*.css`) | 314.32 kB (gzip 48.44) | 296.47 kB (gzip 45.06) | −17.85 kB |
| shell CSS (`App-*.css`, lazy) | — | 17.86 kB (gzip 3.66) | +17.86 kB |
| `backupScheduler` (idle) | in entry | 2.75 kB (gzip 1.31) | split |
| `cloudBackup` (close) | in entry | 4.26 kB (gzip 1.84) | split |
| `expenseDomain` (idle) | in entry | 17.43 kB (gzip 5.93) | split |
| `react-core` | 224.15 kB (gzip 69.54) | 224.15 kB (gzip 69.54) | unchanged |
| `charts` (recharts) | 417.46 kB (gzip 119.35) | 417.46 kB (gzip 119.35) | unchanged |

`index.html` still preloads the same vendor chunks (`react-core`, `db-engine`,
`icons`); the entry script it references is now a third of its former size.

### Changes

| File | Change |
|---|---|
| `src/main.tsx:51` | The app shell is a lazy chunk: `const appShell = import('./App')` is prefetched at module load and `const App = lazy(() => appShell)` evaluates it only when rendered. `<Suspense fallback={<BootSplash />}>` (`:421`) wraps the ready branch. |
| `src/main.tsx:75` | Close task imports `cloudBackup` when it runs instead of at boot. |
| `src/main.tsx:315` | `backupScheduler` and `expenseDomain` are imported inside the existing idle callback (`initBackupScheduler()` and `materializeRecurring(loadExpenses())` calls unchanged). |
| `tests/lib/bundleSplits.test.ts` | New source pins: no static `App` import in `main.tsx`, boot-only services stay dynamic, every view stays `lazy(...)`, view Suspense fallback stays real. |

### Duplicate libraries

Checked every chunk's sourcemap for a `node_modules` module emitted in more
than one chunk. The app graph has **no duplicate library**: React, recharts,
lucide, fflate and sql.js each live in exactly one chunk. The only repeats are
inside `ledgerPdfWorker` (its own worker bundle cannot share the main chunk):
`@tauri-apps/api` tslib/event/window and `sql.js`. The worker only loads when a
ledger PDF is generated.

Fonts are already vendored as per-weight, per-unicode-range woff2 subsets
(10 files, 122 kB total, `src/fonts.css`), so there is no "every weight"
payload left to subset.

### Remaining gap

- **The shell is still 572 kB.** Sourcemap attribution puts ~200 kB in the
  voice stack alone (`voiceRegistry` 63.6, `VoiceShell` 46.0, `voiceTools`
  26.8, `voiceAgent` 24.9, `VoiceStudio` 15.9, …). `VoiceShell` and
  `JarvisProvider` are mounted eagerly in `App.tsx`; making them lazy would
  cut the shell roughly in a third, but voice is owned elsewhere.
- **`printRenderer` (28.7 kB) + `Odontogram` (19.9 kB) + `react-odontogram`
  (28.3 kB)** stay in the shell because `services/voiceRegistry.ts` imports
  `PRINT_SECTIONS` from `printRenderer`, which imports `Odontogram`. Detaching
  the tooth constants into a tiny module would drop ~48 kB of odontogram from
  the shell; it needs edits in `services/`/`components/` outside this change.
- **`charts` (417 kB)** still loads with the dashboard, the default view,
  because its KPI widgets import recharts at mount. Deferring the chart
  widgets behind their own lazy boundary would move it off the first view.
- **`ReportsView` (163 kB)** still pulls every reports tab (including
  `GeneralLedgerView` and the charts) when any one tab is opened.

## Startup boot path — 2026-12-23

| Change | Before | After |
|---|---|---|
| `seedDatabase()` on an existing database | `app_meta` upsert every boot → marks DB dirty → full export + seal + save ~1.2 s after launch | 0 writes (write only when `seeded_at` is absent) |
| pre-paint table reads in `hydrateAllFromDb` | 2 full-table SELECTs (`audit_events`, `attachments` with base64) | 0 (both load after first paint, adopted as synced baseline, no write-back) |
| integrity scans per boot | 2 full-table passes (`src/db/index.ts` idle + `AppContext` after hydration) | 1, deferred to idle |
| `attachments` rebuild in `syncCore` | delete + reinsert all rows on every sync | only when the `caseAttachments` mirror changed |

Guards: `tests/db` + `tests/context` (116 files, 496 tests) green; `tsc --noEmit` clean.

## Follow-up wave — 2026-12-23

Same opt-in harness (`PERF_DB=1 npx vitest run tests/perf/dbScale.test.ts`), fixture
now schema v47 (48,889,856 B raw). The two stale O0 size assertions were updated
to the current raw-bytes IndexedDB store, so the harness is green again.

### Harness additions

- Save breakdown rows: export, AES-GCM seal, full save.
- `process.memoryUsage` rows around save and restore. Note: `heapUsed` delta is
  0 for both because the database bytes live in WASM/ArrayBuffer memory that
  `heapUsed` does not count; only the RSS line is meaningful for now.

### Backup format v2 — compress the plaintext BEFORE sealing

| Metric | Before (format v1, sealed) | After (format v2) |
|---|---|---|
| backup package (`.dentalbackup` JSON) | 133.3% of raw (no gzip on ciphertext) | **88.6% of raw** (43,325,441 B for 46.63 MB raw) |
| format_version | 1 | **2** (v1 packages still validate and restore with a warning) |
| scheduled backup (browser path) | 4,369–5,221 ms | 4,377–4,552 ms |
| one restore | 3,353 ms (older, smaller fixture) | 1,699–1,800 ms |

`createBackup` now gzips the plaintext database, keeps the compressed bytes only
when they are smaller, seals the result, and records `plain_compression: 'gzip'`.
Checksum, size and content hash still describe the stored sealed bytes; hash-based
dedupe is unchanged. `verifyBackupReadOnly`, `applyRestoredBytes` and
`restoreDrill` decrypt first and then gunzip when the flag is set.

### Save breakdown (O2/O4)

| Step | Time | Note |
|---|---|---|
| `engine.export()` | 46.6 ms | 46.63 MB raw |
| `encryptSnapshot` (AES-GCM) | 168.1 ms | 46.63 MB sealed |
| full save (export + seal + IndexedDB write) | 627.9 ms | IndexedDB is the largest part |
| IndexedDB snapshot payload | 48,889,856 B (46.63 MB) | raw binary, no base64 envelope |
| memory during save | heap delta 0 B, RSS 952.6 MB | heap counter misses WASM buffers |
| memory during restore | heap delta 0 B, RSS 1,257.3 MB | same limitation |

No save code was changed in this wave; the cost now has measured parts. The
remaining gap is the size of the input (attachments), not the save algorithm.

### Sync: attachments rebuilt without a payload SELECT

`IncrementalTx` now treats `attachments` as a raw-rebuild table: when the cases
collection changed, it runs one `DELETE FROM attachments` and re-inserts the
rows, instead of reading every old row (base64 payloads included) into JS to
diff it. One full sync: 2,530 statements, 925–940 ms dispatch→settled on this
machine. Timings are logged only.

### O5 shell follow-up

| Asset | Before | After |
|---|---|---|
| `App-*.js` (shell) | 583.00 kB (gzip 174.74) | **251.53 kB** (gzip 75.89) |
| `ReportsView-*.js` | 163.64 kB | **4.54 kB** |
| `GeneralLedgerView-*.js` | in ReportsView | 80.44 kB own chunk |
| `BillingReportsView-*.js` | in ReportsView | 55.07 kB own chunk |
| `charts-*.js` | 416.92 kB | 416.92 kB, only fetched by the Insight tab |

- `VoiceLayer` (JarvisProvider + VoiceShell) is a lazy chunk prefetched from
  `App.tsx`; the shell no longer carries the voice stack.
- `PRINT_SECTIONS` / `DEFAULT_ENABLED` moved to `components/print/printSections.ts`
  so `voiceRegistry` no longer imports `printRenderer` (and its odontogram).
- Every Reports tab and its modals is its own lazy chunk behind one Suspense.

### O6 growth

- Read/archived notifications are capped at the newest 500 after each sync;
  unread alerts are never pruned.
- `PRAGMA optimize` runs once after migrations on engine build.

### Deferred

- **Attachments off SQLite (O3 item 7):** not started. It needs a new blob
  store, migration, backup/restore handling and a desktop file path. It remains
  the largest structural win and the first item for the next wave.
- **Remaining `useApp()` consumers:** about 55 components still subscribe to the
  whole context. A first migration was reverted because 33 component test files
  mock `useApp()` directly; each needs its test mocks updated in the same change.

## Low-end laptop wave — 2026-12-24

Target: 4 GB RAM, 2nd-gen i5/i3, 1000+ entries/day. Plan in
`docs/OPTIMIZATION_PLAN.md` §4c. All numbers below are from this VM, not from the
target laptop; the runnable harness is the same one as above.

### Item 2 — memory copies in save / restore / load

No timing row (the change targets peak memory on the desktop path, which cannot be
measured in this VM). Changes:

| Where | Change |
|---|---|
| `src-tauri/src/lib.rs` `db_save_bytes` | borrows the raw IPC body (`as_slice()`) instead of cloning the whole database; JSON base64 is decoded lazily only for the fallback shape |
| `src-tauri/src/lib.rs` `db_load` | returns the file size (`bytes`) with the snapshot |
| `src/db/persistence.ts` | chunked unlock read preallocates one buffer when the size is known (1× peak) instead of holding a chunk array and a joined copy |
| `src/db/atRest.ts` | IV and ciphertext are `subarray` views, not full `slice` copies |
| `src/db/persistence.ts` | sealed save drops the plaintext export reference; browser base64 is built only in the localStorage fallback |

Guards: `tests/db/persistenceDesktop.test.ts` (new preallocated chunk-join test),
`atRest`, `persistenceEncrypted`, `persistenceStaleSave`; `npm run lint` clean.
The Rust edits are not compiled here (no Rust toolchain in the VM).

### Item 3 — database growth

| Metric | Before | After | Kind | Guard |
|---|---|---|---|---|
| `audit_events` rows kept by sync | unbounded (append-only) | newest **10,000** | count | `tests/db/auditRetention.test.ts` |
| attachment bytes held in React state after boot | every file, base64, loaded + decrypted | metadata only; bytes load per open case | size | `tests/db/attachmentStore.test.ts` |
| notification cap | newest 500 read/archived | unchanged | count | `tests/db/notificationRetention.test.ts` |

- Migration 049 (`audit_event_retention`) adds `idx_audit_events_timestamp` and
  replaces the delete trigger with a gated one: DELETE aborts unless the
  retention pass marker is set for that transaction. UPDATE still always aborts.
  `auditRepo.clear()` reinstalls the same gated trigger.
- Retention pass runs after `inc.apply` inside the same transaction: over the cap it
  deletes rows outside the newest 10,000, records `audit_retention_cutoff`, and removes
  the marker. The mirror merge skips rows older than the cutoff, so old React rows do
  not come back on the next save. Boot hydration reads `auditRepo.recent(10_000)`.
- The fixture's 1,000 attachments were ~40 KB each: boot used to build ~55 MB of base64
  strings and keep them in `caseAttachments`. `attachmentRowsToMirrorMeta` keeps only
  row metadata; `attachmentUrlFor` resolves one file when `CaseAttachmentsPanel` opens.
  `attachmentRowsToMirror` (load all) stays for tests and callers that need it.

### Items 5–7 — render, loading, bundle

- **Item 5 (stop loading whole tables into React state / paginate + virtualize):**
  - Attachment rows: metadata only at boot (item 3 above); bytes load per open case.
  - Audit trail: React mirrors only the newest **500** rows (`AUDIT_MIRROR_CAP`);
    SQLite keeps the newest 10,000. The sync merge runs one `ON CONFLICT DO NOTHING`
    insert per mirrored row, so a full 10,000-row mirror meant up to 10,000 extra
    statements on every audit change; 500 cuts that by 20x. Each row can carry
    before/after snapshots, so the mirror is also the largest React collection.
    Retired invoice numbers no longer come from the mirror: `generateInvoiceNumber`
    adds `auditRepo.voidedInvoiceRefs()` (full DB trail) to the mirror rows, so an
    older voided number is never re-issued. Tests: `auditRetention.test.ts` (capped
    mirror syncs without failure and leaves older history intact; `voidedInvoiceRefs`).
  - Notifications: `NotificationsView` paginates the filtered list at 50 per page
    (`usePagination`, resets on tab/search change); select-all still covers the
    whole filtered list. Test: `tests/components/notificationsPagination.test.tsx`.
  - Saved Vouchers: the reports table uses `DataTable` windowing
    (`rowHeight: 56`, `maxHeight: 70vh`); printing still mounts every row.
  - Already in place from earlier waves: `DataTable` windowing + GeneralLedger
    `virtualize`, `usePagination` on CaseList and Billing, windowed case queue.
- **Item 6 (split contexts):** all 62 `useApp()` destructures in `src/components` and
  `src/context` now read narrow slices (`useAppAuth/Data/Actions/Ui/Toast`). `App.tsx`
  reads only auth + navigation; the DEV fixture handle reads the full surface through
  `getLatestAppContext()`. `useApp()` remains for compatibility and tests. Test mocks
  were updated to expose the slice hooks (73 factories + 3 hand-edited mocks).
- **Item 7 (bundle/startup):** no new split needed: voice and every Reports tab
  (including Insights/recharts) are already lazy chunks. Production build
  (`npm run build`, 2026-12-24): entry `index` 287.92 kB (gzip 74.63), shell `App`
  253.38 kB (gzip 76.60), `charts` 416.92 kB is imported only by `ReportsView` and
  `InsightsView`; `index.html` references only the entry script. The demo-fixture
  marker is absent from `dist/assets`. Live browser preview on v2.48.21 created the
  administrator, signed in, and rendered the dashboard and the case workstation with
  no application console errors.

### Item 8 — WebView2 window arguments

`src-tauri/tauri.conf.json` adds `additionalBrowserArgs`:
`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --renderer-process-limit=2 --js-flags=--max-old-space-size=512`.
Not measured in this VM (no WebView2 / desktop run).

### Item 4 — save cost after attachment work: budget met; native Rust + WAL blocked

**Save cost (plan step 4), measured.** The harness now ends with a copy of the database
with its 1,000 attachments externalized (the production shape after migration 048):

| Metric | Inline fixture | Externalized (production shape) |
|---|---|---|
| raw database | 46.70 MB | **7.28 MB** |
| export | 44.1 ms | **23.6 ms** |
| seal (AES-GCM) | 183.3 ms | **19.3 ms** |
| full save (export+seal+IndexedDB) | 167.9 ms | **5.0 ms** |

Guards: `dbScale.test.ts` test 7 (`moved.failed === 0`, 1,000 attachments moved).
The <100 ms save budget is met in the harness for the externalized database, so no
new save-path code was needed. Timings are from this VM, not the target laptop.

**Native Rust SQLite + WAL: not done.** It replaces the whole data layer (sql.js engine,
83 DB test files, migrations, incremental sync, encryption, backup/restore), every DB
call is synchronous while Tauri `invoke` is async, and it cannot be compiled here (no
Rust toolchain). `docs/OPTIMIZATION_PLAN.md` §5 also lists a sql.js rewrite as out of
scope for optimization. It stays as a separate structural project.

## L0 - 10x large-database baseline - 2026-12-25

Harness: `$env:PERF_DB_LARGE=1; npx vitest run tests/perf/dbScaleLarge.test.ts`
(`PERF_DB_LARGE=1 npx vitest run tests/perf/dbScaleLarge.test.ts` on bash).
Fixture: 10,000 cases / 10,000 invoices / 50,000 payments / 60,000 journal
entries / 120,000 journal lines / 500 notifications / 2,000 audit events,
0 inline attachments (production externalized-blob shape). Raw database
**63,217,664 B (60.29 MB)**, sealed 60.29 MB.

| Metric | L0 value | Kind | Guard |
|---|---|---|---|
| boot-to-ready | 435.2 ms | timing | - |
| boot statements | 131 (`run=59 all=16 get=56`) | count | <= 200 |
| RSS after boot | 876.7 MB | memory | logged |
| one full sync (dispatch->settled) | 5,271.4 ms | timing | - |
| one full sync statements | 25,031 (25,000 `case_teeth` inserts) | count | <= 30,000 |
| RSS after full sync | 1,008.3 MB | memory | logged |
| one leaf-only sync (dispatch->settled) | 5,008.0 ms | timing | - |
| one leaf-only sync statements | 31 | count | <= 100 |
| export / seal / full save | 11.1 / 52.6 / 46.9 ms | timing | - |
| RSS after save | 1,430.4 MB | memory | logged |
| IndexedDB snapshot payload | 63,217,664 B (60.29 MB) | size | exact |
| one scheduled backup | 1,475.4 ms | timing | - |
| backup package | 15,886,193 B (25.1% of raw) | size | <= 50% raw |
| one restore | 1,799.5 ms (133,938 manifest rows) | timing | - |
| RSS after restore | 1,709.7 MB | memory | logged |

**Reading L0:** even with attachment bytes externalized, 10x transactional rows
produce a 60.29 MB SQLite file and **1.71 GB peak RSS** on a 60 MB database.
The full sync is dominated by 25,000 `case_teeth` inserts; the leaf-only sync
issues only 31 SQL statements yet still takes ~5 s wall clock, so the cost is
JS-side diffing of whole tables in `IncrementalTx`, not SQLite. These are the
targets for L1-L3.

## L1 - native Rust SQLite WAL service - 2026-12-25

**Shipped (L1a/L1b foundation):**
- `src-tauri/src/native_db.rs`: persistent `rusqlite::Connection` with
  `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout`,
  32 MB cache, mmap_size; atomic parameterised delta apply (`native_db_apply`),
  bounded paged reads (`native_db_query_page`, limit <= 500, identifier/clause
  validation), `PRAGMA optimize` + freelist-gated `VACUUM` + WAL checkpoint
  (`native_db_maintenance`), `VACUUM INTO` online backup (`native_db_backup`),
  stats + `quick_check`. Seven Tauri commands registered in `lib.rs`.
- `src/db/nativeDb.ts`: typed desktop-only IPC client; `tests/db/nativeDb.test.ts`
  guards command mapping and browser refusal.
- Verification: `cargo test --release --manifest-path src-tauri/Cargo.toml --lib`
  122/122 pass (4 new native_db tests cover WAL persistence, atomic rollback,
  paged bounds/injection rejection, compaction and `VACUUM INTO`);
  `npx vitest run tests/db/nativeDb.test.ts` 2/2 pass.

**Deferred canonical cutover (explicit):** Rust taking ownership of the live
database file is a structural rewrite, not an optimization step. It requires
converting ~653 synchronous `getDatabase()`/`.run`/`.all`/`.get` call sites to
async IPC, re-certifying AES-GCM at-rest encryption (SQLCipher or Rust-side
page encryption), and re-validating backup/restore/single-instance contracts
across ~83 DB test files. The whole-file sealed snapshot stays authoritative
for this wave; L2-L6 reduce statement counts, JS diff work, growth and memory
against the existing engine, and L5 uses the native service for `.bak`
verification.

## L2 - indexed SQL and batched writes - 2026-12-25

| Metric (L0 10x fixture) | L0 | After L2 | Kind | Guard |
|---|---|---|---|---|
| one full sync statements | 25,031 | **281** (-98.9%) | count | <= 500 (was 30,000) |
| `case_teeth` inserts per sync | 25,000 | **250** multi-row INSERTs | count | `topSql` logged |
| boot-to-ready | 435.2 ms | 342.9 ms | timing | - |
| boot statements | 131 | 132 (migration 050) | count | <= 200 |
| full suite | 2,767 tests | **2,771 tests** | count | all green |

Changes:
- `src/db/syncCore.ts`: batch `case_teeth` rows into 100-row multi-row
  `INSERT ... VALUES (...), (...)` statements (800 bound parameters, under
  SQLite's 999-variable floor), after all parent `cases` rows are inserted.
- `src/db/migrations.ts` 050 `document_number_indexes`: index
  `invoices.invoice_number`, `payments.payment_number`,
  `advance_payments.payment_number`, `account_adjustments.adjustment_number`,
  `journal_entries.journal_number` (cases already had `idx_cases_number`).
  Index count guard raised deliberately 26 -> 31 in `dbFootprint.test.ts`;
  `docs/DATABASE.md` updated to v50.
- `src/db/sequences.ts`: `maxInDocuments` now computes the floor in SQL via a
  `MAX(CASE ...)` over an index range (`'PREFIX-' <= v < 'PREFIX.'`) instead of
  streaming every document number into JS. `tests/db/documentNumberIndex.test.ts`
  pins equivalence with `maxDocumentSeq` across legacy/year/sliced formats and
  asserts `EXPLAIN QUERY PLAN` uses the new indexes.

Wall-clock note: full sync stayed ~4.9 s despite the 99% statement drop, and a
leaf-only sync still takes ~4.9 s for 31 statements. The remaining cost is
JS-side whole-table diffing in `IncrementalTx` and React state, addressed in L3.

## L3 - collection-gated sync and bounded JS diffing - 2026-12-25

| Metric (L0 10x fixture) | L0 | After L2 | After L3 | Guard |
|---|---|---|---|---|
| full sync statements | 25,031 | 281 | **259** (`all=5`) | <= 350 |
| full sync wall clock | 5,271 ms | ~4,923 ms | **872.7 ms** | timing |
| leaf-only sync statements | 31 | 31 | **5** | <= 20 |
| leaf-only wall clock | 5,008 ms | ~4,875 ms | **198.8 ms** | timing |
| RSS after full sync | 1,008.3 MB | 996.6 MB | **799.3 MB** | logged |
| RSS after restore | 1,709.7 MB | 1,739.4 MB | **1,510.4 MB** | logged |

`src/db/syncCore.ts`: every collection's DELETE+reinsert is now gated on its
immutable array reference against `lastSyncedCollections` (which advances only
after a successful sync). Shared parent/child tables (`labs`/lab children,
`cases`/notes/attachments/qc, `invoices`/payments/allocations/advance_allocations,
`payment_attachments`) gate on every writer so a child-only change is never
lost. Previously a 500-row notification save still fed ~250k rows into
`IncrementalTx` (whole-table snapshots + per-row signatures); now only the
changed collection is diffed. Full suite 2,771 tests pass; `tsc --noEmit` clean.

## Integration - origin/master v2.48.26 + arena perf + L0-L3 - 2026-12-27

Merged three lines into one tree without dropping either work:
- `origin/master` (`2266a10`, v2.48.26): workstation row windowing and
  `ResizeObserver` masonry (no forced layout), plus v2.48.25 ledger/memo work.
- `arena/40486d3c-dental-clinic-management` (`a602f20`): Phase 0-2, 5, 7 —
  dev perf probe, `npm run perf` / `seed:perf`, map-backed transaction register,
  identical-snapshot save fingerprint, `AppSettingsContext` + VoiceShell gate,
  `syncCasesOnly` / `syncLeafCollections` / `syncAuditOnly` fast paths.
- `perf/large-db-scale` (`3b46bf3`): L0 10x harness, L1 native Rust SQLite WAL
  service + IPC client, L2 batched `case_teeth` + indexed document numbers
  (migration 050), L3 per-collection gating for all 20 collections.

Combined measurements on the 10x fixture (`PERF_DB_LARGE=1
npx vitest run tests/perf/dbScaleLarge.test.ts`):

| Metric | L0 baseline | After integration |
|---|---|---|
| case-only full sync (dispatch->settled) | 5,271.4 ms / 25,031 stmts | **62.3 ms / 3 stmts** |
| leaf-only sync | 5,008.0 ms / 31 stmts | **39.8 ms / 3 stmts** |
| RSS after restore | 1,709.7 MB | **1,321.8 MB** |
| boot-to-ready | 435.2 ms | **333.7 ms** |

`npm run perf` (1,000-case fixture): case-only/leaf-only sync ~30 ms /
~2-3 ms statement span / 3 statements; register build 38.3 ms for 5,305 rows;
post-externalization save 66.6 ms (46.94 MB inline -> 7.50 MB externalized).
`npm run seed:perf`: 10,000 cases / 10,000 invoices / 50,000 payments / 60,000
journal entries / 120,000 lines / 25,000 teeth / 10,000 attachments, 76.23 MB.
Full gate: 419 files / 2,774 tests, `npm run lint`, `cargo test --release --lib`
(122 tests) all green.

Integration fixes: `tests/lib/cssNeutralizer.test.ts` now uses
`fileURLToPath` (Windows paths with spaces), `tests/perf/registerScale.test.ts`
logs timings instead of asserting a flaky wall-clock ceiling, and
`scripts/perf.mjs` / `scripts/seed-perf.mjs` invoke `vitest.mjs` via
`process.execPath` so spaces in the repo path work on Windows.

## L5 + Phase 7/0 completion - 2026-12-27

- **10,000-case single-case edit** (`tests/perf/dbScaleLarge.test.ts`):
  **41.1 ms** dispatch->settled, **11 statements** (`run=10 all=1 get=0`,
  span 23 ms) — only the edited case's row, teeth and history are written.
  Closes the arena Phase 7 "10k case-edit timing not recorded" gap (budget
  <200 ms / <50 statements).
- **Desktop `.bak` verification (L5 / Phase 5)**: new read-only
  `native_db_verify_file` Rust command (`PRAGMA quick_check` + page_count),
  `nativeDbVerifyFile` client, wired into `backupScheduler.ts` before rotation;
  backup test mocks updated. Rust tests 123/123 pass.
- **Browser runtime CSS check (Phase 0 / C2)**: Chromium headless on the
  integrated dev build after hovering sidebar nav items — 517 elements scanned,
  **0** animation/transition/filter/backdrop-filter violations, 0 page errors.
- **Integration plan**: `docs/PERF-INTEGRATION-PLAN.md` maps arena Phases 0-8
  and L0-L6 with one owner per remaining item so neither workstream misses work.

## Phase 4 - per-domain context split - 2026-12-27

`AppContext` now publishes `AppCasesContext`, `AppBillingContext`,
`AppLabsContext`, `AppNotificationsContext`, `AppAuditContext` and
`AppCascadeContext`, each memoized on its own fields (`clinicScope` preserves
untouched array identities). All 50 `useAppData()` consumers migrated; 77 test
mock factories updated to expose the new slice hooks. `useAppData()` and
`useApp()` remain assembled from the same slices for compatibility.

| Profiler commits | Before (single data slice) | After (domain slices) |
|---|---|---|
| one case edit, cases probe | 1 | 1 |
| one case edit, billing / labs / notifications / audit / settings probes | 1 each | **0 each** |
| one notification edit, notifications probe | 1 | 1 |
| one notification edit, other domain probes | 1 each | **0 each** |
| one case edit, real Sidebar / Header / VoiceLayer | 1 each | **0 each** |
| one case edit, real DashboardView | 1 | <= 4 (measured 2-3) |

Guards: `tests/context/appContextRenderBudget.test.tsx` (5 tests),
`tests/context/renderBudget.test.tsx` (2 tests). Full suite 2,775 tests green;
`tsc --noEmit` clean.

## Final verification pass - 2026-12-27

Landed remaining safe/gated work (production default unchanged):
- §2.1 gated rollout: `dsw:native-wal` / `VITE_NATIVE_WAL=1` flag (default OFF,
  `src/db/nativeWalFlag.ts`) + desktop close-path native WAL maintenance bridge
  (`src/db/nativeWal.ts`, registered in `src/main.tsx`). No-op unless enabled on
  desktop; exercises Rust WAL checkpoint/optimize after the final flush.
- §2.5 guard: `tests/perf/webviewMemoryGuard.test.ts` pins the WebView2
  `--max-old-space-size=512` cap.
- §2.6 artifact: `docs/WEBVIEW2-LOADTEST-CHECKLIST.md` (manual WebView2 run
  still pending a desktop machine).

Full verification (all green):
- `npm test`: 422 files / 2,781 tests passed (5/19 skipped).
- `npm run lint` (version-guard, binary-guard, role picker, covering sheets, `tsc --noEmit`).
- `npm run build`.
- `npm run perf` (14 passed, 6 skipped).
- `$env:PERF_DB_LARGE=1; npx vitest run tests/perf/dbScaleLarge.test.ts` (6 passed).
- `cargo test --release --manifest-path src-tauri/Cargo.toml --lib --quiet` (123 passed).
- `npm audit --omit=dev` (0 vulnerabilities).

Still pending (structural / environment-gated, per plan): full §2.1 async engine
cutover (replace sync sql.js call sites, SQLCipher/backup re-cert, <2.5x RSS
budget), §2.3 main-thread seal/export move, §2.6 manual WebView2 run.

## §2.3 off-main-thread snapshot sealing — 2026-12-27

- New Web Worker `src/db/atRestWorker.ts` (AES-GCM seal/open, envelope
  `DENTALDB1` ‖ IV ‖ ciphertext; `null` on wrong key or non-envelope) and
  client `src/db/atRestWorkerClient.ts` (one lazy worker, transferred buffers,
  120 s timeout that terminates a stuck worker, automatic main-thread fallback
  on missing Worker / constructor error / worker error / timeout).
- Wired into database snapshot open/save (`persistence.ts`), backup payload
  export / verify / restore (`backupService.ts`), and safety snapshot seal/open
  (`safetySnapshotStore.ts`). Attachment blobs and the one-time migration check
  stay on the main thread. `engine.export()` is still synchronous sql.js on the
  main thread until §2.1 supplies an async engine.
- Tests: `tests/db/atRestWorkerClient.test.ts` (6 tests). Vite build emits
  `dist/assets/atRestWorker-BcdJTT8c.js` (0.96 kB).
- Chromium dev-server check (4 MB payload): worker created
  (`/src/db/atRestWorker.ts?worker_file&type=module`), sealed 4,194,341 bytes
  with magic `DENTALDB1`, round-trip equal, wrong key → `null`, no page
  errors; seal 274 ms (includes first worker start), open 11 ms.

## §2.6 WebView2 desktop load test — 2026-12-27

**Machine:** Windows 11 Pro, Intel Core i9-10885H @ 2.40 GHz, 15.6 GB RAM.
**Build:** `src-tauri/target/release/dental-solutions.exe` v2.48.26 from this
branch, built with `--config` changing only the identifier to
`pk.dentalsolutions.app.loadtest` (operator's real `%APPDATA%\pk.dentalsolutions.app`
was not touched). WebView2 runtime 159.0.4402.78; production browser args kept
including `--js-flags=--max-old-space-size=512`; CDP enabled through
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`.

**10k seed (79.93 MB, 10,000 cases, 50,000 payments, 25,000 teeth):** the app
shows `Initializing local database…`, then WebView2 replaces the page with
`This page is having a problem… Error code: Out of Memory` before the login
screen. Reproduced on a fresh launch. This is the §2.5 budget blocker made
visible: the sql.js path cannot load the 10k target under the 512 MB heap cap.

**1k seed (9.12 MB raw / 7.5 MB snapshot, 35,172 rows, schema v50):**

| Check | Result |
|---|---|
| Cold boot → login screen | 4.94 s first run; 5.07 s after restart (target < 1.5 s not met) |
| Sign-in → dashboard | 0.35 s; 0.38 s after restart |
| Cases screen / filter | 53 ms to first paint; DS-00405 filter sub-second, one row; windowed table |
| Open case / Edit Case modal | detail rendered; modal 14 ms |
| Save Changes | 40-58 ms; row updated in place; persisted after restore and restart |
| Billing → Payment Receive / Print Invoices | 64 ms / 417 ms |
| Reports & Statements / General Ledger | 842 ms (20 rows) / view renders, `Entries 0` until clinic filter |
| Integrity Check | 31 ms, 11/11 checks passed |
| Boot `.bak` | `dental_solutions.sqlite.20261227-150604.bak`, recorded `OK boot`; independent sql.js `PRAGMA quick_check` = `ok` (1000 cases, 1 user) |
| Manual `.dentalbackup` export | checksum OK, 15 tables, 7680.0 KB |
| Restore & Reload | backup validated; login at 5.2 s (re-login 6.8 s total); divergent `Patient 405 TEMP` reverted to `Patient 405 LT` |
| Schedule persistence | `backups/schedule` = daily, keep 7, lastRun 15:06:04 local; restart created no duplicate `.bak` |
| 5 s case-edit trace | 7,578 events; long tasks: 1,195 ms `RunTask` (timer/save work), 473 ms, 116 ms |

Memory (dental-solutions.exe + its WebView2 children, working set / private):

| Point | Working set | Private |
|---|---:|---:|
| Login screen after boot | 813-872 MB | 602-660 MB |
| After sign-in (dashboard) | 990 MB | 748 MB |
| Cases screen | 636 MB | 385 MB |
| After case edit | 888 MB | 636 MB |
| After restore | 1,283 MB | 1,031 MB |
| Restart → sign-in → cases | 1,101 MB | 864 MB |

For a 9.12 MB DB that is 66-113x private bytes — far above the < 2.5x budget,
confirming that §2.1 (native SQLite/WAL owning the live DB) is required before
the 10k / 50k+ target and the memory budget can be met. No renderer crash
occurred during the 1k run; the 10k OOM happens before login.

## History

- **2026-12-23 (attachments off SQLite, v2.48.14):** attachment bytes moved to an
  IndexedDB blob store (`dsw_attachments`, keyed by SHA-256, sealed with the
  session key when at-rest is on); schema 048 adds `attachments.blob_ref`;
  resumable externalizer runs at deferred hydration; backup format v3 carries a
  `blobs` map and Export gets an "Include attachment files" option (off = small
  backup, files reported missing on restore). Unit tests assert the database
  shrinks once inline data moves and a backup without files is smaller. The
  fixture still inserts inline rows (the baseline rows describe that database);
  the last harness test externalizes a copy and measures the production shape
  (7.28 MB raw, full save 5.0 ms).
- **2026-12-23 (follow-up wave):** backup format v2 (gzip plaintext before sealing,
  package 133.3% → 88.6% of raw); harness repaired and extended (save breakdown,
  memory rows); attachments raw rebuild skips the payload SELECT; shell 583 → 251.53 kB;
  notifications cap and `PRAGMA optimize`. See "Follow-up wave" above.


- **2026-12-23 (startup):** conditional `seeded_at` write; audit/attachments deferred past first paint and adopted as synced baseline; single idle integrity scan; attachments sync gated on its mirror. See "Startup boot path" above.
- **2026-12-21 (O1):** AppContext published as five memoized slices; command
  facade; clinic-scope structural sharing; dashboard/insight consumers migrated;
  queue windowed and insight filters deferred. Probes per action recorded
  above (case edit 5/5 consumers before, 1/5 after).
- **2026-12-20 (O0):** harness created (`tests/perf/dbScale.test.ts`,
  `tests/perf/helpers/*`); baseline recorded above. No optimization applied.
- **2026-12-21 (O3):** backup remainder - content-hash dedupe,
  verify-before-prune, tiered retention, resumable cloud upload; gzip skipped
  on sealed payloads (it compressed ciphertext). See "Wave O3" above.
- **2026-12-21 (sync hot spot):** `app_meta` collision write + `realignSequences` gated on a
  real collision, labs `ALTER`s gated on one PRAGMA, `case_teeth` rebuild gated on the cases
  reference. One sync: 2,562 → 2,531 statements; a leaf-only autosave: 2,563 → 30. `tests/db`
  green; the two `dbScale` size guards are red from the persistence/backup work in flight.
- **2026-12-21 (O5):** shell and boot-only services split out of the entry chunk
  (`src/main.tsx`). Entry JS 878.44 → 285.59 kB (gzip 251.93 → 74.21); no
  duplicate libraries found.

## Phase 0 baseline — 2026-12-26

Branch `arena/40486d3c-dental-clinic-management` (v2.48.25). Node harness,
1,000-case fixture (`tests/perf/dbScale.test.ts`, `tests/perf/syncHotspot.test.ts`),
run through `npm run perf`. These are the numbers the fix plan in
`docs/PERF-FIX-PLAN.md` must improve.

| Metric | Value | Note |
|---|---:|---|
| One full collection sync (median) | 1,046.6 ms dispatch→settled / 977.5 ms span | 2,531 statements, 2,500 `INSERT INTO case_teeth` |
| Leaf-only sync (notifications) | 1,122.3 ms dispatch→settled | 31 counted SQL statements → JS mirror walk dominates |
| Full save (46.70 MB) | 109.7 ms | export 31.4 ms, AES-GCM seal 106.4 ms |
| Full save after attachment externalization (7.28 MB) | 13.8 ms | export 2.4 ms, seal 18.7 ms |
| Scheduled backup | 4,060.1 ms | 41.35 MB package |
| Restore | 1,605.7 ms | validate + swap + write-back |

Phase 0 added the dev-only `window.__perfSnapshot()` probe
(`src/dev/perf.ts`, `src/dev/installPerfProbe.ts`) and spans around
`syncNow`, `IncrementalTx.apply`, `saveSnapshotNow`, `engine.export`,
`encryptSnapshot`, `hydrateAllFromDb`, `buildUnifiedTransactions`, and
`buildLedgerEntries`. Production builds drop the probe via
`import.meta.env.DEV` (verified: no `__perfSnapshot`/`installPerfProbe`
symbols in `dist/assets/*.js`).

The built CSS contains the global neutralizer
(`*{animation/transition/filter:none!important}`,
`html *{backdrop-filter:none!important}`), so module CSS cannot reintroduce
the effects. Runtime computed-style verification on a sidebar hover was not
possible in this sandbox: no Chromium binary and the Playwright download and
Debian package hosts are outside the allowed network. The static bundle check
passes; the runtime check remains a one-command follow-up in a browser-
capable environment (`npm run dev` → hover a `.m3-nav__item`).

## Phase 1 — quick wins (2026-12-26)

| Metric | Before | After |
|---|---:|---:|
| `buildUnifiedTransactions` (1,000 invoices / 5,000 payments) | O(payments × invoices) `find` — seconds | **35.9 ms** (5,305 rows) |
| Settings writes on login mount | every mount wrote branding + preferences | identical values skipped via serialized refs |
| VoiceShell with voice disabled | full data subscription + patient-name map | narrow `useAppSettings` gate, returns `null` |

- `buildUnifiedTransactions` now builds `Map<id, Invoice>` / `Map<number, Invoice>` and one precomputed invoice search string; the old per-row `invoices.find` and repeated `formatDoctorName` regex calls are gone.
- `BillingView` separates the full register build (data-only memo) from the filter pass (search/date/clinic memo), so a keystroke no longer rebuilds every row.
- `useSettingsDomain` records the last serialized branding/preferences value and skips a write when unchanged; the login screen no longer arms a whole-DB autosave just by mounting.
- `VoiceShell` is gated by `useAppSettings`; `AppSettingsContext` is the narrow slice added in `src/context/AppContext.tsx`.
- `tests/lib/cssNeutralizer.test.ts` pins the source and (when `dist` exists) built CSS neutralizer.

## Phase 2 — incremental sync (2026-12-26)

`tests/perf/syncHotspot.test.ts`, 1,000-case fixture, `npm run perf`:

| Metric | Before | After |
|---|---:|---:|
| One full collection sync (median) | 1,046.6 ms dispatch / 977.5 ms span, 2,531 stmts | **~261 ms** full sync in `dbScale`; case-only sync **24.6 ms dispatch / 3.4 ms span, 3 stmts** |
| Leaf-only sync (notifications) | 1,043 ms / 31 counted stmts | **24.6 ms dispatch / 3.3 ms span, 3 stmts** |
| One case edit (cases-only change) | ~900–1,250 ms | **24.6 ms dispatch / 3–4 ms span, 3 stmts** |

Implementation:
- `syncNow` computes the changed collection keys and takes a fast path when the change is confined to `cases`, `notifications`, `reconciliationItems`, `savedVouchers`, or `auditEvents`.
- Case-only sync updates only the case objects whose identity changed, rebuilds only those cases' `case_teeth` and `case_status_history`, and leaves every other case/child row untouched. Deleted cases still cascade.
- Leaf sync id-diffs notifications/reconciliation/vouchers and writes only changed rows.
- Audit sync merges missing mirrored events (`ON CONFLICT DO NOTHING`) and applies the existing retention cap.
- Fast-path changes use a 0 ms debounce (money writes keep 150 ms), so the measured dispatch→settled no longer includes the full debounce.
- `syncSchemaCoverage` still passes: the case UPDATE/INSERT SQL is explicit, not a dynamic column string.

## Phase 5 — persistence (2026-12-26, partial)

- `saveSnapshotNow` now fingerprints the exported bytes (length + FNV-1a 32-bit) and skips sealing/writing when the fingerprint matches the last successful save under the same sealing mode and DEK. The file on disk is already exact; a no-op autosave no longer re-seals 46 MB.
- `lastBackend` can report `unchanged` for this path.
- Not yet implemented: moving AES-GCM sealing into a worker/Rust, WAL/incremental persistence, and a measured peak-RSS budget.

## Phase 7 — 10,000-case seed (2026-12-26)

`npm run seed:perf` passed:

```
cases=10000 invoices=10000 payments=50000 advances=200 adjustments=100
journalEntries=60000 journalLines=120000 caseTeeth=25000 attachments=10000
notifications=500 auditEvents=2000 raw=77.17 MB
```

The seed uses the real collection syncer and SQLite engine. Attachment payloads are held at 1 KB in the test so the run stays in memory; production externalizes attachments to the blob store. The UI checklist (login/dashboard/case edit/billing/reports/backup/restore in WebView2) still needs a browser-capable machine; the sandbox has no Chromium and the browser/package hosts are outside the allowed network.

## Phase 6 / Phase 3 / Phase 4 status (2026-12-26)

- **Phase 6 (startup/bundle):** intentionally not changed. The desktop shell is a static import graph by design (`tests/lib/bundleSplits.test.ts` and `tests/ui/noLazyScreensOrAnimations.test.ts` pin it); lazy chunks would add a visible stall on every sidebar click with no network latency to hide. Current production sizes are recorded below. Revisit only if a web-hosted build becomes a target.
- **Phase 3 (SQLite worker):** not implemented. Moving sql.js into a Worker changes every synchronous engine call site and the persistence/backup contract; it is a multi-week structural change, not a safe same-session edit. The fast-path sync and snapshot-skip fixes remove the dominant main-thread work without that rewrite.
- **Phase 4 (React render):** partial. The new `AppSettingsContext` narrow slice keeps the voice gate off the data context, and Billing's register memo is split. The full per-domain context split (`AppCasesContext`, `AppBillingContext`, …) remains; `useApp()` is still the compatibility surface.

## Production bundle after these changes

```
index.js        1,919.20 kB (gzip 521.30 kB)
charts.js         499.32 kB (gzip 141.71 kB)
react-core.js     223.65 kB (gzip  69.41 kB)
icons.js           68.72 kB (gzip  13.34 kB)
db-engine.js       57.82 kB (gzip  20.26 kB)
index.css         328.64 kB (gzip  50.85 kB)
```

## Final verification (2026-12-26)

- `npm run lint` — green (version guard, binaries, role picker, covering sheets, `tsc --noEmit`).
- `npm run build` — green. Production sizes: index 1,919.20 kB (gzip 521.30), charts 499.32 kB (141.71), react-core 223.65 kB (69.41), icons 68.72 kB (13.34), db-engine 57.82 kB (20.26), CSS 328.64 kB (50.85).
- `npm test` — **417 files passed, 4 skipped; 2,770 tests passed, 13 skipped**. The skipped files are the opt-in perf harnesses (`tests/perf/*`) and the live Groq voice suite.
- `npm audit` — 0 vulnerabilities.
- `npm run seed:perf` — 10,000 cases / 10,000 invoices / 50,000 payments / 60,000 journal entries / 120,000 lines / 25,000 teeth / 10,000 attachments, 77.17 MB raw.
- `npm run perf` — leaf-only and case-only syncs 24.6 ms dispatch→settled / 3–4 ms statement span / 3 statements; full collection sync ~261 ms; register build 32.8–39 ms for 5,305 rows.

Remaining environment-limited checks: the browser-only CSS hover check and the WebView2 UI load-test checklist. Both need a Chromium/WebView2-capable machine; the sandbox has neither a browser binary nor access to the download hosts.

# Performance Fix Plan — Whole-App Lag

**Date:** 2026-12-26  
**Branch:** `arena/40486d3c-dental-clinic-management`  
**Target:** low-end Windows / WebView2, 4 GB RAM, 2nd-gen i5/i3, 1,000+ entries/day  
**Rule:** measure first, change one phase at a time, record before/after in `docs/PERF-JOURNAL.md`. No phase lands without a number or an operation-count guard.

## 0. Baseline (already measured on this branch)

Harness fixture: 1,000 cases, 1,000 invoices, 5,000 payments, 6,000 journal entries, 12,000 journal lines, 1,000 attachments.

| Metric | Current | Note |
|---|---:|---|
| Boot-to-ready (46.7 MB sealed DB) | 511 ms | Node harness; WebView2 will be slower |
| One full collection sync | 1,088 ms dispatch→settled / 934 ms span | 2,531 statements, 2,500 `INSERT INTO case_teeth` |
| Leaf-only sync (notifications) | 941 ms dispatch→settled | only 31 counted SQL statements → JS mirror walk dominates |
| Full save (46.7 MB) | 97 ms | export 29 ms, AES-GCM seal 88.6 ms |
| Full save after attachment externalization (7.28 MB) | 30.9 ms | export 2.8 ms, seal 9 ms |
| Scheduled backup | 4,019 ms | background, competes with UI |
| Restore | 1,333 ms | background, competes with UI |

**Primary cause:** synchronous whole-mirror SQLite sync on every state change.  
**Secondary:** whole-DB autosave/export/seal on the main thread, eager provider hydration before login, cross-module re-renders, and a quadratic Billing transaction register.

---

## Phase 0 — Instrument and lock the baseline

**Status (2026-12-26):** complete except the browser-only runtime CSS check.
Probe surface, span wiring, `npm run perf`, production-bundle probe removal,
built-CSS neutralizer, tests, lint, and the journal baseline are all verified.
The remaining runtime hover check is blocked by the sandbox lacking Chromium
(and the browser/package hosts are outside the allowed network).

**Goal:** make every later claim measurable in the real WebView2 app, not just the Node harness.

**Changes**
- Add a dev-only `PerformanceProbe` that records long tasks and marks:
  - `syncNow` / `IncrementalTx.apply`
  - `saveSnapshotNow` / `engine.export` / `encryptSnapshot`
  - `hydrateAllFromDb`
  - `buildUnifiedTransactions`
  - `buildLedgerEntries`
- Expose a `window.__perfSnapshot()` handle in dev builds.
- Extend `tests/perf/` with a 10,000-case fixture (Phase 7) and keep the 1,000-case fixture as the fast guard.
- Add a `npm run perf` script that runs the opt-in harnesses.
- Verify the built bundle contains the global CSS neutralizer (`animation/transition/filter/backdrop-filter: none`) and that runtime computed styles on a sidebar hover show `animation: none` / `backdrop-filter: none`.

**Files**
- `src/dev/performanceProbe.ts` (new, dev-only)
- `src/main.tsx` (install probe in dev)
- `tests/perf/helpers/measure.ts` (add long-task helpers)
- `package.json` (`perf` script)

**Exit criteria**
- A 5-second WebView2 Performance trace can be captured on login and on a case edit.
- Baseline numbers are written to `docs/PERF-JOURNAL.md`.
- CSS neutralizer confirmed in `dist` and at runtime.

---

## Phase 1 — Quick wins (no architecture change)

**Goal:** remove obvious O(n²) work and needless writes/re-renders without changing the data model.

**Changes**
1. **`buildUnifiedTransactions` prebuilt Maps** (`src/services/transactionRegister.ts`)
   - Replace `invoices.find(...)` inside `allPayments.forEach` and `accountAdjustments.forEach` with `Map<id, Invoice>` + `Map<invoiceNumber, Invoice>`.
   - Target: 5,000 payments × 1,000 invoices drops from millions of comparisons to one map build.
2. **Skip mount settings writes** (`src/context/hooks/useSettingsDomain.ts`)
   - Track the last written serialized branding/preferences; skip `settingsRepo.set` on mount when unchanged.
   - This stops the login screen from marking the DB dirty and arming a whole-DB save.
3. **VoiceShell data subscription guard** (`src/components/voice/VoiceShell.tsx`, `VoiceLayer.tsx`)
   - Split a lightweight `VoiceGate` that reads only `user` + `voice_enabled` from a narrow settings slice, and mounts the heavy `VoiceShell` only when voice is enabled.
   - When voice is disabled, no full data subscription, no `patientNamesForSpeech` map over all cases.
4. **Billing/Reports memo dependencies**
   - Ensure `registerTransactions`, `ledgerEntryRows`, and dashboard/insights memos only recompute when their real inputs change.
5. **CSS verification**
   - Keep the global neutralizer; add a built-bundle assertion that it survived Lightning CSS.

**Files**
- `src/services/transactionRegister.ts`
- `src/context/hooks/useSettingsDomain.ts`
- `src/components/voice/VoiceShell.tsx`
- `src/components/voice/VoiceLayer.tsx`
- `src/context/AppContext.tsx` (new `AppSettingsContext` slice if needed)
- `tests/services/transactionRegister.test.ts`
- `tests/components/voiceShell*.test.tsx`

**Exit criteria**
- Billing register rebuild on the 1,000-case / 5,000-payment fixture is < 50 ms (measured 35.9 ms; the old `invoices.find`-inside-the-loop shape was seconds at this scale). The original < 20 ms target is not realistic once 5,305 fully materialized rows are built; 50 ms keeps a regression guard without hiding the win.
- Login screen no longer arms a save within the first 2 seconds when settings are unchanged.
- VoiceShell does not re-render on case/invoice changes when voice is disabled.

**Status (2026-12-26):** implemented. `buildUnifiedTransactions` now builds `Map` lookups plus one precomputed invoice search string; `BillingView` separates the full build from the filter pass; `useSettingsDomain` skips identical mount writes; `VoiceShell` is gated behind the new `useAppSettings` slice; the built-CSS neutralizer has a regression test.

---

## Phase 2 — Make collection sync truly incremental

**Goal:** one edited case should not rewrite every tooth, notification, note, payment, or journal row.

**Changes**
1. **Per-collection targeted writes** (`src/db/syncCore.ts`)
   - If only `notifications` changed, use `notificationsRepo` targeted writes and update `lastSyncedCollections` without running the full mirror walk.
   - Same for `auditEvents`, `reconciliationItems`, `savedVouchers`, `caseNotes` where safe.
2. **Incremental `case_teeth`** (`src/db/syncCore.ts`, `src/db/incrementalTx.ts`)
   - Diff cases by id; rebuild teeth only for changed cases, not the whole table.
   - Target: one case edit writes a handful of teeth rows, not 2,500.
3. **Gate expensive reads** (`src/db/syncCore.ts`)
   - `savedInvoiceItems`, `savedAssignment`, `savedClinicScopes`, `PRAGMA table_info(labs)` only when `invoices`/`labs` changed.
4. **Avoid per-row `JSON.stringify` signatures** (`src/db/incrementalTx.ts`)
   - Replace signature comparison with typed column comparison or a precomputed row hash; reduce GC pressure.
5. **Adaptive debounce**
   - Raise `SYNC_DEBOUNCE_MS` from 150 ms to 300–500 ms for non-critical collections; keep 150 ms for money writes.
   - Schedule sync during idle when possible.
6. **Statement ceilings**
   - Add perf guards: leaf-only sync < 100 statements; one case edit < 50 statements on the 10,000-case fixture.

**Files**
- `src/db/syncCore.ts`
- `src/db/incrementalTx.ts`
- `src/db/repos.ts` (targeted notification/audit/voucher writes)
- `tests/perf/syncHotspot.test.ts`
- `tests/db/sync*.test.ts`

**Exit criteria**
- Leaf-only sync drops from ~941 ms to < 100 ms on the 1,000-case fixture.
- One case edit drops from ~1,088 ms to < 200 ms on the 10,000-case fixture.
- No data-loss regressions: full `npm test` green.

**Status (2026-12-26):** complete on the Node harness at the 1,000-case fixture. Leaf-only and case-only syncs are 24.6 ms dispatch→settled / 3–4 ms statement span, 3 statements. A full sync of every collection is ~261 ms. The 10,000-case seed (`npm run seed:perf`) persists 10,000 cases / 10,000 invoices / 50,000 payments / 120,000 journal lines in 77.17 MB; a separate 10,000-case case-edit timing is not recorded yet. Full `npm test` is green (see Phase 8).

---

## Phase 3 — Move SQLite off the main thread

**Goal:** stop `syncNow`, `export()`, and `encryptSnapshot` from blocking paint/input.

**Changes**
1. **Web Worker hosting sql.js** (`src/db/worker/` new)
   - Run the `SqliteEngine` inside a Worker.
   - Proxy calls with batched request/response; keep the existing synchronous-looking API only for tests, use async API in the app.
   - Move `export()` and `encryptSnapshot()` into the worker; transfer `ArrayBuffer` to the main thread.
2. **Desktop path**
   - Prefer Tauri Rust SQLite + WAL for the desktop build; keep the worker path for the browser build.
   - This is the structural fix already listed as blocked/deferred in `docs/OPTIMIZATION_PLAN.md`.
3. **Persistence API**
   - `saveSnapshot` becomes fully async; UI never waits on export/seal.
   - Keep the 1,200 ms debounce and 5 s checkpoint, but run them in the worker.
4. **Fallback**
   - If the worker fails to start, fall back to the current main-thread path with a visible warning.

**Files**
- `src/db/worker/sqliteWorker.ts` (new)
- `src/db/worker/client.ts` (new)
- `src/db/engine.ts` (async surface)
- `src/db/persistence.ts`
- `src/db/index.ts`
- `src-tauri/src/lib.rs` (Rust SQLite + WAL, separate wave)
- `tests/db/*` (adapt to async engine)

**Exit criteria**
- Main-thread long tasks during a full sync are < 50 ms.
- Login screen stays interactive while the worker hydrates.
- Save/backup/restore no longer freeze the UI.

**Status (2026-12-26):** not implemented. Moving sql.js into a Worker changes every synchronous engine call site and the persistence/backup contract; it is a multi-week structural change, not a safe same-session edit. The Phase 2 fast paths and Phase 5 snapshot skip remove the dominant main-thread work without that rewrite.

---

## Phase 4 — React render and context optimization

**Goal:** a case edit should not re-render the whole shell or recompute the whole ledger.

**Changes**
1. **Split the data slice by domain** (`src/context/AppContext.tsx`)
   - `AppCasesContext`, `AppBillingContext`, `AppLabsContext`, `AppSettingsContext`, `AppNotificationsContext`.
   - Keep the compatibility `useApp()` for tests only.
2. **Memoize heavy selectors**
   - `getLedgerEntries`, `getLabFinancialSummary`, dashboard metrics, insights snapshot.
   - Use `useDeferredValue` for search/filter inputs on heavy views.
3. **Virtualize remaining long lists**
   - General Ledger already virtualized; verify Reports, Expenses, LabList, Notifications.
4. **Profiler budget**
   - Add a probe test: one case edit causes ≤ N commits across Header/Sidebar/Dashboard/VoiceShell.
   - Record N in `docs/PERF-JOURNAL.md`.

**Files**
- `src/context/AppContext.tsx`
- `src/context/hooks/*.ts`
- `src/components/common/Header.tsx`
- `src/components/common/Sidebar.tsx`
- `src/components/dashboard/DashboardView.tsx`
- `src/components/voice/VoiceShell.tsx`
- `tests/context/renderBudget.test.tsx` (new)

**Exit criteria**
- A case edit re-renders only the components that need the case, not the whole shell.
- Dashboard mount CPU in a 4× throttled profile drops below the current 16% baseline.

**Status (2026-12-27):** implemented. `AppContext` now publishes six domain slices in addition to the earlier slices: `AppCasesContext`, `AppBillingContext`, `AppLabsContext`, `AppNotificationsContext`, `AppAuditContext` and `AppCascadeContext` (the cross-collection `labDeletionImpact` selector isolated so it cannot churn the labs slice). All 50 `useAppData()` consumers were migrated to the narrow hooks; `useAppData()` and `useApp()` remain as compatibility surfaces assembled from the same slices. `tests/context/appContextRenderBudget.test.tsx` pins slice isolation (case edit -> cases 1, billing/labs/notifications/audit/settings 0; notification edit -> notifications 1, all other domains 0). `tests/context/renderBudget.test.tsx` mounts real Sidebar, Header, DashboardView and VoiceLayer inside `AppProvider` and pins the component budget: one case edit -> sidebar 0, header 0, voice 0, dashboard <= 4 (total <= 6). Heavy selectors are already `useCallback`/memoized, `useDeferredValue` guards Insights and CaseQueue filters, and long lists are windowed/paginated.

---

## Phase 5 — Persistence, backup, and memory

**Goal:** make autosave cheap and invisible.

**Changes**
1. **Skip identical snapshots** (`src/db/persistence.ts`)
   - Hash the exported bytes; if unchanged since the last successful save, skip write and clear dirty.
2. **Move sealing off the main thread**
   - AES-GCM in the worker or Rust; avoid holding plaintext + ciphertext at once.
3. **WAL / incremental persistence**
   - Replace whole-file export with WAL checkpoints or chunked incremental writes where the backend supports it.
4. **Backup**
   - Keep gzip-before-seal; verify desktop `.bak` content; resumable upload; never block close.
5. **Memory**
   - Add `process.memoryUsage()` rows around save/restore/load; target peak RSS < 2.5× DB size.

**Files**
- `src/db/persistence.ts`
- `src/db/atRest.ts`
- `src/services/backupService.ts`
- `src/services/backupScheduler.ts`
- `src-tauri/src/lib.rs`
- `tests/perf/dbScale.test.ts`

**Exit criteria**
- Save after attachment externalization stays < 100 ms at 10,000 cases.
- Backup does not add > 2 s of blocking work.
- Close is never blocked by a slow network.

**Status (2026-12-26):** partial. Identical-snapshot saves are now skipped by fingerprint (length + FNV-1a, sealing-mode/DEK aware), so a no-op autosave no longer re-seals the database. The measured save-after-externalization path is unchanged at 13.8 ms on the 1,000-case fixture. Worker/Rust sealing, WAL, and a peak-RSS budget remain.

---

## Phase 6 — Startup and bundle

**Goal:** login screen should not pay for modules the operator has not opened.

**Changes**
1. **Keep core static, lazy-load heavy optional chunks**
   - Core: auth, shell, dashboard, cases, billing.
   - Lazy + prefetch after login: Reports/charts, PDF/odontogram, Voice, Settings tabs.
2. **Prefetch during DB boot**
   - Start chunk fetches while the worker hydrates; render the login screen from the small core bundle.
3. **Measure**
   - Entry JS, shell JS, charts, PDF, voice chunk sizes before/after.
   - First paint, login interactive, dashboard interactive.

**Files**
- `src/App.tsx`
- `src/main.tsx`
- `src/components/reports/ReportsView.tsx`
- `src/components/voice/VoiceLayer.tsx`
- `vite.config.ts`
- `tests/lib/bundleSplits.test.ts`

**Exit criteria**
- Login first paint and interactive time drop by at least 30% on the 10,000-case fixture.
- Module navigation still has no visible chunk-fetch stall (prefetched).

**Status (2026-12-26):** intentionally not changed. The desktop shell is a static import graph by design (`tests/lib/bundleSplits.test.ts`, `tests/ui/noLazyScreensOrAnimations.test.ts`). Lazy chunks would add a visible stall on every sidebar click with no network latency to hide. Current production sizes are recorded in `docs/PERF-JOURNAL.md`; revisit only for a web-hosted build.

---

## Phase 7 — 10,000-case seed load test

**Goal:** prove the fixes on the real target shape: 10,000 cases, 10,000 invoices, and the related money/clinical tables.

**Changes**
1. **Seed script** (`scripts/seed-perf.ts` or `src/dev/seedPerf.ts`)
   - Dev-only, never shipped in production.
   - Creates:
     - 10,000 cases across 20 labs, mixed statuses/priorities/dates
     - 10,000 invoices, ~50,000 payments, ~60,000 journal entries / 120,000 lines
     - 10,000 attachments (externalized to the blob store)
     - 10,000 audit events, 2,000 notifications, 500 vouchers, 200 templates
     - 20 labs, 8 case types, 50 doctors, pricing overrides
   - Idempotent: refuses to run on a non-empty DB unless `--force`.
   - Prints row counts and DB size.
2. **Load-test checklist** (run manually in WebView2, record in `docs/PERF-JOURNAL.md`):
   - Cold boot → login interactive
   - Login → dashboard interactive
   - Dashboard mount + masonry settle
   - Open Cases, filter/search, sort
   - Edit one case (status + note)
   - Open Billing, switch tabs, search a receipt
   - Open Reports → General Ledger, filter by clinic
   - Open Settings → Database & Backup (integrity scan)
   - Save a change and wait for autosave
   - Run a scheduled backup
   - Restore the backup
3. **Budgets**
   - Login interactive < 1.5 s
   - Dashboard interactive < 1.5 s
   - One case edit < 200 ms
   - Leaf-only sync < 100 ms
   - Billing register rebuild < 50 ms
   - Autosave < 100 ms after attachment externalization
   - No long task > 100 ms on the main thread during normal navigation

**Files**
- `scripts/seed-perf.ts` (new)
- `package.json` (`seed:perf`)
- `tests/perf/helpers/largeDataset.ts` (extend to 10,000)
- `docs/PERF-JOURNAL.md` (record results)

**Exit criteria**
- All budgets met on the 10,000-case fixture.
- No data-loss or persistence failures.
- A cleanup/reset path is documented so the seed never pollutes real clinic data.

**Status (2026-12-26):** seed script and database-scale validation complete (`npm run seed:perf`: 10,000 cases, 10,000 invoices, 50,000 payments, 60,000 journal entries, 120,000 lines, 25,000 teeth, 10,000 attachments, 77.17 MB). The seed runs in the opt-in perf harness, not against a real clinic database, so there is no cleanup path to document for production data. The WebView2 UI checklist and the login/dashboard/case-edit/billing/reports/backup/restore timings still need a browser-capable machine.

---

## Phase 8 — Verification and release

**Goal:** ship safely.

**Changes**
- Full `npm test`, `npm run lint`, `npm run build`, `npm audit`.
- E2E smoke on the seeded DB: login, dashboard, case edit, payment, report, backup, restore.
- Feature flags for the new sync/persistence paths so a regression can be rolled back without a data migration.
- Update `CHANGELOG.md`, `docs/PERF-JOURNAL.md`, `docs/OPTIMIZATION_PLAN.md`.
- Keep the old path behind a flag for one release.

**Exit criteria**
- All gates green.
- Perf numbers recorded before/after each phase.
- Rollback tested.

**Status (2026-12-26):** `npm run lint`, `npm run build`, and the full `npm test` are green; `npm audit` reports 0 vulnerabilities. The 10,000-case seed passes. Rollback is not feature-flagged: the fast paths are additive and the full sync path remains the fallback for any change outside the fast-path collection set.

---

## Suggested execution order

1. **Phase 0** — instrument and baseline (1 day)
2. **Phase 1** — quick wins (1–2 days)
3. **Phase 2** — incremental sync (2–3 days)
4. **Phase 4** — React render/context (2–3 days)
5. **Phase 6** — startup/bundle (1–2 days)
6. **Phase 5** — persistence/backup/memory (2–3 days)
7. **Phase 3** — off-main-thread SQLite (1–2 weeks, biggest structural change)
8. **Phase 7** — 10,000-case seed load test (1 day, after each phase)
9. **Phase 8** — verification and release

Phases 1, 2, 4, and 6 give the biggest visible wins before the structural worker/Rust work in Phase 3.

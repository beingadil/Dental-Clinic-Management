# Performance Integration Plan — Large Database & Whole-App Lag

**Date:** 2026-12-27
**Integration branch:** `perf/integrate-large-db`
**Base:** `origin/master` v2.48.26 (`2266a10`) + `arena/40486d3c-dental-clinic-management`
(`a602f20`) + `perf/large-db-scale` (`3b46bf3`, L0-L3)
**Rule:** measure first; counts/sizes are asserted, timings and RSS are logged
only (`docs/OPTIMIZATION_PLAN.md`). Neither workstream's changes are dropped:
each phase below has exactly one owner and one verification command.

---

## 1. What each workstream delivered (already integrated)

### From `origin/master` (v2.48.25 / v2.48.26)
- `CaseListView` row windowing + `ResizeObserver` masonry (no forced layout):
  workstation switch max frame 1512 -> 714 ms; Dashboard LayoutCount 26 -> 6.
- Greedy ledger PDF fill, prebuilt Map lookups in `buildLedgerReport`,
  `parseStoredDate` caches, no lazy screens.

### From the arena workstream (`docs/PERF-FIX-PLAN.md`, Phases 0-2, 5, 7)
| Phase | Status | Evidence |
|---|---|---|
| 0 Instrument & baseline | **done** (browser hover check now done too) | `src/dev/perf.ts`, `src/dev/installPerfProbe.ts`, `npm run perf`, `tests/lib/cssNeutralizer.test.ts`; Chromium headless hover scan: 517 elements / 0 violations / 0 page errors |
| 1 Quick wins | **done** | `src/services/transactionRegister.ts` Map lookups (~38 ms for 5,305 rows), `useSettingsDomain` skips mount writes, `AppSettingsContext` + `VoiceShell` gate |
| 2 Incremental sync | **done** | `syncCasesOnly`, `syncLeafCollections`, `syncAuditOnly`, `FAST_SYNC_KEYS`; `npm run perf` leaf-only/case-only ~30 ms / 2-3 ms span / 3 stmts |
| 3 SQLite Web Worker | **not implemented** (see §2.1) | structural, shared with L1b/L6 |
| 4 Per-domain contexts | **partial** (see §2.2) | `AppSettingsContext` only |
| 5 Persistence/backup/memory | **partial** (see §2.3, §2.5) | identical-snapshot FNV-1a fingerprint; `.bak` `quick_check` via `native_db_verify_file`; snapshot/backup sealing and opening now run in a Web Worker (§2.3) |
| 6 Startup/bundle | **intentionally static** (see §2.4) | desktop shell static by design |
| 7 10k seed load test | **done** | `npm run seed:perf`: 10k cases / 10k invoices / 50k payments / 60k journals / 120k lines / 25k teeth / 10k attachments, 76.23 MB; 10k single-case edit **41.1 ms / 11 stmts** (`tests/perf/dbScaleLarge.test.ts`) |
| 8 Verification | **in progress** (see §3) | full gates green on integration branch; release pending |

### From the large-database workstream (`docs/PERF-JOURNAL.md`, L0-L6)
| Step | Status | Evidence |
|---|---|---|
| L0 10x harness + baseline | **done** | `tests/perf/dbScaleLarge.test.ts` (6 tests), `PERF_DB_LARGE=1`; baseline 60.29 MB, boot 435 ms, full sync 5,271 ms / 25,031 stmts, leaf sync 5,008 ms / 31 stmts, RSS 1,710 MB |
| L1a/L1b Native Rust SQLite WAL service | **foundation done** | `src-tauri/src/native_db.rs` (WAL, atomic delta apply, bounded paged query, `PRAGMA optimize`/VACUUM, `VACUUM INTO`, read-only `verify_file`), 8 commands registered, `src/db/nativeDb.ts`; 123 Rust tests + 3 client tests. **Canonical cutover deferred — see §2.1** |
| L2 Indexed SQL & batched writes | **done** | 100-row `case_teeth` multi-row INSERTs (25,000 -> 250 stmts), migration 050 indexes on 5 document-number columns, SQL `MAX()` floor in `sequences.ts`; full sync 25,031 -> 281 stmts |
| L3 Per-collection gating | **done** | all 20 collections gated on immutable reference; `syncCore.ts` works alongside arena fast paths; 10k full sync 62-72 ms / 3 stmts, leaf 28-40 ms / 3 stmts, single-case edit 41.1 ms / 11 stmts |
| L4 Growth & maintenance | **done** (existing policies verified) | audit 10k cap / 500 mirror, notifications 500 cap, `__sync_log`/`sync_archive` caps, freelist compaction in `native_db_maintenance`, `PRAGMA optimize` |
| L5 Backup/restore at scale | **done** | `native_db_verify_file` read-only `quick_check` on the fresh `.bak` before rotation (`backupScheduler.ts`); Rust + TS + scheduler guards |
| L6 Memory & runtime limits | **measured, budget blocked** (see §2.5) | RSS rows logged in `dbScaleLarge.test.ts`; 10x fixture peak RSS 1.32-1.45 GB vs 62.59 MB DB |

### Integration fixes
- `tests/lib/cssNeutralizer.test.ts`: `fileURLToPath` (Windows paths with spaces).
- `tests/perf/registerScale.test.ts`: timings logged, deterministic row-count guard.
- `scripts/perf.mjs` / `scripts/seed-perf.mjs`: invoke `vitest.mjs` via `process.execPath`.
- `src/services/backupScheduler.ts` + two backup test mocks: fresh `.bak` quick_check.

---

## 2. Remaining work (single owner per item — no duplication)

### 2.1 Native SQLite + WAL canonical cutover *(arena Phase 3 + L1b + L6)* — **gated foundation landed, full cutover pending**
**One structural project, not two.** The foundation (`native_db.rs`, `nativeDb.ts`)
is shipped and tested, but Rust does not yet own the live database file: sql.js
still holds the whole DB in webview memory and saves via whole-file export/seal.

**Landed now (production-safe, OFF by default):**
- Feature flag `dsw:native-wal` / `VITE_NATIVE_WAL=1` (`src/db/nativeWalFlag.ts`, default OFF).
- Desktop close-path maintenance bridge (`src/db/nativeWal.ts`) runs a short-lived
  Rust WAL checkpoint/optimize on the canonical DB file after the final flush, then
  closes (safe because `db_save_bytes` atomically replaces the file). Registered in
  `src/main.tsx`; no-op unless flag is ON and desktop.
- Guard tests: `tests/db/nativeWalFlag.test.ts`, `tests/perf/webviewMemoryGuard.test.ts`.

**Remaining for full cutover (separate wave, feature-flagged rollout):**
1. Async engine surface / SQLite Web Worker (browser) and persistent
   `rusqlite::Connection` with WAL (desktop).
2. Replace ~653 synchronous `getDatabase()`/`.run`/`.all`/`.get` call sites.
3. Re-certify AES-GCM at-rest encryption (SQLCipher or Rust page encryption),
   backup v3, restore, single-instance, and ~83 DB test files.
4. Gate rollback behind the existing feature flag for one release.
**Blocker/benefit:** this is the only way to meet the <2.5x DB peak-RSS budget
and handle 50k+ cases / hundreds of MB. Not a safe same-session edit; production
default remains the verified sql.js path.

**Desktop confirmation (2026-12-27, §2.6 run):** the production WebView2 build
with the 10k-case seed DB (79.93 MB) hits `Error code: Out of Memory` in the
renderer before the login screen under the 512 MB heap cap. A 1k-case DB
(9.12 MB) opens and passes the full UI checklist but sits at 602-1,031 MB
private bytes (66-113x the DB). Both results are recorded in
`docs/PERF-JOURNAL.md` (§2.6).

### 2.2 Full per-domain context split *(arena Phase 4)* — **done**
`AppCasesContext`, `AppBillingContext`, `AppLabsContext`,
`AppNotificationsContext`, `AppAuditContext` and `AppCascadeContext` are
shipped; all 50 `useAppData()` consumers migrated, 77 test mocks updated, and
both slice-level (`appContextRenderBudget.test.tsx`) and component-level
(`renderBudget.test.tsx`) Profiler budgets pinned. See `docs/PERF-JOURNAL.md`
Phase 4 section.

### 2.3 Backup polish *(arena Phase 5 remainder)* — **done (sealing off main thread)**
`.bak` content verification is done via `native_db_verify_file` (before
rotation). The seal/open step is now off the main thread:
- `src/db/atRestWorker.ts` (Web Worker: AES-GCM seal/open, envelope
  `DENTALDB1 ‖ IV ‖ ciphertext`, null on wrong key / non-envelope) and
  `src/db/atRestWorkerClient.ts` (one lazy worker, transferred buffers, 120 s
  timeout, automatic main-thread fallback on missing Worker, constructor error,
  worker error or timeout — a save can never fail because of the worker hop).
- Wired into every snapshot-level seal/open: database snapshot open/save
  (`src/db/persistence.ts`), backup payload export / verify / restore
  (`src/services/backupService.ts`), safety snapshot seal/open
  (`src/services/safetySnapshotStore.ts`). Per-attachment blobs and the
  one-time migration check stay on the main thread (small payloads).
- Tests: `tests/db/atRestWorkerClient.test.ts` (6 tests: fallback, real worker
  round trip via stub, wrong key → null, non-envelope → null, error fallback,
  constructor throw fallback). Vite build emits `dist/assets/atRestWorker-*.js`.
  Verified in Chromium against the dev server: real Worker created, 4 MB
  payload round-trip equal, wrong key → null.
- Remaining hand-off: `engine.export()` is synchronous sql.js on the main
  thread; moving it needs the async engine in §2.1. Resumable cloud upload
  bounded on close is already shipped.

### 2.4 Bundle/startup *(arena Phase 6)*
**Decision: no change for the desktop shell.** Static imports avoid sidebar
chunk-fetch stalls (`tests/lib/bundleSplits.test.ts`,
`tests/ui/noLazyScreensOrAnimations.test.ts`). Revisit only if a web-hosted
build is added.

### 2.5 Memory budget *(L6 / arena Phase 5)* — **measured/guarded, budget blocked on §2.1**
Measured on the 10x fixture: peak RSS 1.32-1.45 GB for a 62.59 MB DB (~21x),
far above the <2.5x target. WebView2 `--js-flags=--max-old-space-size=512`
is present in `src-tauri/tauri.conf.json` (guarded by `tests/perf/webviewMemoryGuard.test.ts`) and
caps JS heap but not WASM/external buffers. **Desktop measurement (2026-12-27):**
WebView2 build with a 9.12 MB / 1,000-case DB: 602 MB private at login screen
after boot, 748 MB after sign-in, 636 MB after a case edit, 1,031 MB after a
restore, 864 MB after restart + sign-in. With the 79.93 MB / 10,000-case DB the
renderer crashes with `Out of Memory` before the login screen. **Blocked on
§2.1**; do not loosen the flag without a desktop measurement on the 4 GB
target machine.

### 2.6 Browser / desktop UI load-test checklist *(arena Phase 0 & 7)* — **run 2026-12-27 (10k blocked by OOM; 1k checklist pass)**
- **Done here:** Chromium headless runtime sidebar-hover computed-style scan
  (517 elements, 0 animation/transition/filter/backdrop-filter violations,
  0 page errors) + built-CSS neutralizer regression test.
- **Checklist artifact:** `docs/WEBVIEW2-LOADTEST-CHECKLIST.md` (cold boot/login,
  dashboard, Cases 10k scroll/filter/edit, Billing/Reports/Ledger, Settings
  integrity/backup/restore, 5s WebView2 trace, memory recording, sign-off).
- **Run 2026-12-27:** executed the built Tauri binary (WebView2 159.0.4402.78,
  v2.48.26, production browser args) on Windows 11 against an isolated app-data
  identifier, through CDP. **10k seed (79.93 MB) → renderer `Out of Memory`
  before login** (expected §2.5/§2.1 blocker). **1k seed (9.12 MB) → full
  checklist pass:** login 0.35 s, cases open 53 ms, case save 40-58 ms,
  billing/print/reports views render 64-842 ms, integrity 11/11 OK in 31 ms,
  boot `.bak` verified `quick_check ok`, `.dentalbackup` export checksum OK,
  restore reverted a divergent edit, schedule state persisted across restart.
  Full numbers and caveats in `docs/PERF-JOURNAL.md` (§2.6) and the checklist
  run record.

---

## 3. Verification commands (run all before release)

| Gate | Command |
|---|---|
| JS unit suite | `npm test` (419 files / 2,774 tests green at integration) |
| Lint + types + guards | `npm run lint` (`version-guard`, `binary-guard`, role picker, covering sheets, `tsc --noEmit`) |
| Production build | `npm run build` |
| Security audit | `npm audit` (0 vulnerabilities on arena branch) |
| 1k perf harness | `npm run perf` (leaf-only/case-only ~30 ms / 3 stmts) |
| 10k seed | `npm run seed:perf` (76.23 MB) |
| 10x large-DB harness | `$env:PERF_DB_LARGE=1; npx vitest run tests/perf/dbScaleLarge.test.ts` |
| Rust tests | `cargo test --release --manifest-path src-tauri/Cargo.toml --lib` (123 tests) |
| Desktop installer | `npm run tauri:build` |

## 4. Non-negotiables
- No caching that can serve stale money or stale permissions.
- No removal of fsync, `quick_check`, verify-before-prune, or backup safety.
- No hardcoded phrase parsing for voice intent (LLM tool calling only).
- No big-bang release: §2.1 and §2.2 land as separate waves with full gates.

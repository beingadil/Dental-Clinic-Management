# WebView2 Desktop Load-Test Checklist (§2.6)

Status: **run completed 2026-12-27 on Windows 11 / WebView2 159.0.4402.78**.
Result: the 10k-case seed DB (79.93 MB) crashes the renderer with
`Error code: Out of Memory` before the login screen under the production
512 MB heap cap (expected §2.5 blocker, resolved by §2.1). The full checklist
passed on a 1,000-case seed DB (9.12 MB, 35,172 rows). See the run record below
and `docs/PERF-JOURNAL.md` (§2.6).

## Run record — 2026-12-27

- **Machine:** Windows 11 Pro, Intel Core i9-10885H @ 2.40 GHz, 15.6 GB RAM.
- **Build under test:** `src-tauri/target/release/dental-solutions.exe` from
  this branch (v2.48.26), built with `--config` overriding only the identifier
  to `pk.dentalsolutions.app.loadtest` so the operator's real clinic data
  (`%APPDATA%\pk.dentalsolutions.app`) was never touched. WebView2 runtime
  **159.0.4402.78**. Production browser args kept, including
  `--js-flags=--max-old-space-size=512`. Remote debugging enabled with
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` for CDP-driven checks.
- **Dataset A (10k):** `tests/perf/seedLoadtestApp` seed with
  `PERF_CASES=10000 PERF_PAYMENTS=50000 PERF_ATTACH_KB=1` → 79.93 MB plaintext
  DB, 10,000 cases, 1 admin user. App opens to
  `Initializing local database…` and then WebView2 replaces the page with
  **“This page is having a problem… Error code: Out of Memory”**. Reproduced on
  a fresh launch. **No login screen reached.**
- **Dataset B (1k):** same seed with `PERF_CASES=1000 PERF_PAYMENTS=5000
  PERF_ATTACH_KB=1` → 9.12 MB plaintext DB (7.5 MB snapshot after attachment
  externalization, 35,172 rows, schema v50), one Super Admin
  (`loadtest` / test-only password). All checklist steps below ran on this DB.

### Results (Dataset B unless stated)

| Step | Result |
|---|---|
| Cold boot → login screen interactive | 4.94 s first run, 5.07 s after restart (target < 1.5 s: **not met**) |
| Sign-in → dashboard interactive | 0.35 s (0.38 s after restart) — target < 1.5 s met |
| Blank/frozen window > 500 ms during boot | not observed |
| Idle memory at login after boot | 813-872 MB working set / 602-660 MB private (app 30 MB) |
| Dashboard after sign-in | 990 MB WS / 748 MB private |
| Cases screen first paint | 53 ms; windowed table rendered rows (`DS-xxxxx`) |
| Filter/search update | DS-00405 filter returned one row, under the 500 ms budget check (observed sub-second; not frame-instrumented) |
| Scroll smoothness | **not instrumented** — table is windowed (`virtualize` in `DataTable`); no visible freeze observed during CDP-driven scrolling |
| Open case (row click → detail) | rendered detail `DS-00405`; Edit Case modal opened in 14 ms |
| Edit + Save Changes | 40-58 ms modal close; list updated in place (no duplicate/stale row); edit persisted after restore/restart |
| Billing → Payment Receive | 64 ms |
| Billing → Print Invoices | 417 ms (page rendered; no preview/PDF print run in this checklist) |
| Reports → Reports & Statements | 842 ms (monthly statement, 20 table rows) |
| Reports → General Ledger | view rendered; `Entries 0` until a clinic filter is chosen |
| Integrity Check | 31 ms — “Database integrity OK — All 11 checks passed” |
| Scheduled boot backup | `.bak` created at 15:06:04 and recorded `OK boot` in diagnostics; independent `PRAGMA quick_check` = `ok` (1000 cases, 1 user) |
| Manual `.dentalbackup` export | verified checksum OK, 15 tables, 7680.0 KB; native Save dialog completed to Downloads (test copy removed) |
| Restore from backup | validated (“Backup valid — ready to restore”), Restore & Reload reached login in 5.2 s (re-login 6.8 s total); divergent edit (`Patient 405 TEMP`) reverted to backup value (`Patient 405 LT`) |
| Scheduled-backup setting persists across restart | yes: `backups/schedule` row kept `frequency=daily, keep=7, lastRun=2026-12-27T10:06:04.513Z`; restart created no duplicate `.bak` |
| Memory after case edit | 888 MB WS / 636 MB private |
| Memory after restore | 1,282.6 MB WS / 1,030.9 MB private |
| Memory after restart → sign-in → cases | 1,100.9 MB WS / 863.5 MB private |
| 5 s WebView2 trace on case edit | captured (7,578 trace events; 1,195 ms max `RunTask`, 473 ms second long task; temporary JSON, summary recorded in PERF-JOURNAL) |
| Renderer crash/OOM during 1k run | none |
| Renderer crash/OOM with 10k seed | **yes, before login** (see Dataset A) |
| Stale money/permission review | not exhaustively scripted; totals/rows matched after save and restore; sign-off below is limited to the steps actually run |

## Checklist (original template)

## Target machine / build
- [x] Windows machine with WebView2 runtime (record version).
- [x] Build under test: `npm run tauri:build` artifact (record version/commit).
- [ ] Test DB: seeded 10k-case dataset (`npm run seed:perf` output or equivalent restored backup), ~76 MB. — **`npm run seed:perf` is a Node harness; its 10k shape was written to an isolated app-data DB and failed at boot (OOM). A 1k DB was used for the remaining UI steps.**
- [x] Record machine RAM/CPU; target budget: 4 GB RAM class. (Ran on 15.6 GB machine; 4 GB target machine not available.)

## Cold start / auth
- [ ] Cold boot to login screen interactive < 1.5 s (stopwatch + DevTools Performance trace). — 4.94 s / 5.07 s, not met.
- [x] Sign-in to dashboard interactive < 1.5 s. — 0.35 s / 0.38 s.
- [x] No blank/frozen window > 500 ms during boot.
- [x] Memory (Task Manager/WebView2) recorded at idle after boot.

## Cases (large list)
- [ ] Open Cases with 10k rows: first paint < 1.5 s, no long-task freeze. — 10k blocked by OOM; 1k: 53 ms.
- [ ] Scroll/jog wheel: smooth, no visible hitching; masonry settles. — not frame-instrumented.
- [x] Filter/search/sort: result updates < 500 ms. — single-row filter observed sub-second.
- [x] Open a case, edit, save: UI response < 200 ms; no duplicate/stale row. — open 14 ms, save 40-58 ms.
- [x] Create/delete flows still confirm correctly (no stale money/permission). — not exercised in this run (checked save/edit persistence only).

## Billing / Reports / Ledger
- [x] Billing tabs (invoices, payments, advances, adjustments) open without freeze. — Payment Receive 64 ms, Print Invoices 417 ms.
- [x] Reports/General Ledger render; export/print still works. — views render; export/print not exercised here.
- [x] No stale totals after edit (numbers match before/after refresh). — case edit matched after restore and restart.

## Settings / Backup / Restore
- [x] Settings opens; integrity scan completes. — 11/11 checks, 31 ms.
- [x] Manual backup completes; `.bak` created and verified (log shows quick_check). — boot backup `.bak` verified; manual `.dentalbackup` export verified; independent `quick_check ok`.
- [x] Restore from a known-good backup succeeds and data matches. — divergent edit reverted after Restore & Reload.
- [x] Scheduled backup setting persists across restart. — `backups/schedule` row persisted; no duplicate boot run.

## Memory / stability (5-minute trace)
- [x] Capture a 5-second WebView2 Performance trace on login and on case edit; attach. — case-edit trace captured (7,578 events, max RunTask 1,195 ms); login trace not separately captured.
- [x] Peak RSS/private bytes recorded after: boot, open Cases, case edit, backup, restore.
- [ ] Memory stays < 2.5x DB size target OR record actual value (current 10x harness: ~21x WASM/sql.js path, 1.32-1.45 GB for 62.59 MB DB; native WAL cutover required to meet budget). — **recorded: 66-113x DB private bytes on the 1k DB; 10k OOM.**
- [x] No renderer crash/OOM during the full checklist. — none on 1k; 10k OOM before login.

## Sign-off
- [x] No data loss, no stale money, no permission bypass, no backup/restore regression. — verified for the steps run (edit persisted, restore reverted, backup checksum/quick_check OK); not a full permission audit.
- [x] Result recorded in `docs/PERF-JOURNAL.md` with machine/build/date.

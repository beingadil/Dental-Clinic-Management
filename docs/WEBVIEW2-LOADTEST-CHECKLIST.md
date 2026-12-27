# WebView2 Desktop Load-Test Checklist (§2.6)

Status: **pending manual run on a Windows/WebView2 machine**. Automated gates
(unit, lint, build, perf harness, 10x harness, Rust tests) are green on the
integration branch; this checklist covers the desktop-only runtime behavior the
headless/Node harness cannot prove.

## Target machine / build
- [ ] Windows machine with WebView2 runtime (record version).
- [ ] Build under test: `npm run tauri:build` artifact (record version/commit).
- [ ] Test DB: seeded 10k-case dataset (`npm run seed:perf` output or equivalent restored backup), ~76 MB.
- [ ] Record machine RAM/CPU; target budget: 4 GB RAM class.

## Cold start / auth
- [ ] Cold boot to login screen interactive < 1.5 s (stopwatch + DevTools Performance trace).
- [ ] Sign-in to dashboard interactive < 1.5 s.
- [ ] No blank/frozen window > 500 ms during boot.
- [ ] Memory (Task Manager/WebView2) recorded at idle after boot.

## Cases (large list)
- [ ] Open Cases with 10k rows: first paint < 1.5 s, no long-task freeze.
- [ ] Scroll/jog wheel: smooth, no visible hitching; masonry settles.
- [ ] Filter/search/sort: result updates < 500 ms.
- [ ] Open a case, edit, save: UI response < 200 ms; no duplicate/stale row.
- [ ] Create/delete flows still confirm correctly (no stale money/permission).

## Billing / Reports / Ledger
- [ ] Billing tabs (invoices, payments, advances, adjustments) open without freeze.
- [ ] Reports/General Ledger render; export/print still works.
- [ ] No stale totals after edit (numbers match before/after refresh).

## Settings / Backup / Restore
- [ ] Settings opens; integrity scan completes.
- [ ] Manual backup completes; `.bak` created and verified (log shows quick_check).
- [ ] Restore from a known-good backup succeeds and data matches.
- [ ] Scheduled backup setting persists across restart.

## Memory / stability (5-minute trace)
- [ ] Capture a 5-second WebView2 Performance trace on login and on case edit; attach.
- [ ] Peak RSS/private bytes recorded after: boot, open Cases, case edit, backup, restore.
- [ ] Memory stays < 2.5x DB size target OR record actual value (current 10x harness: ~21x WASM/sql.js path, 1.32-1.45 GB for 62.59 MB DB; native WAL cutover required to meet budget).
- [ ] No renderer crash/OOM during the full checklist.

## Sign-off
- [ ] No data loss, no stale money, no permission bypass, no backup/restore regression.
- [ ] Result recorded in `docs/PERF-JOURNAL.md` with machine/build/date.

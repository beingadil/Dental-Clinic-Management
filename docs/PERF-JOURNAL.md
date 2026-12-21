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

## What later waves measure against this

| Wave | Metric in this journal | Budget / target |
|---|---|---|
| O1 render/state | not covered here — use the React Profiler (commits per action) | record N commits |
| O2 persistence/IPC | one full save, IndexedDB payload, sync statements | save < 100 ms @ 50 MB, peak memory < 2.5× DB |
| O3 backup | scheduled backup, backup package, gzip ratio, restore | package < 40% raw, backup < 2 s blocking |
| O4 memory | add `process.memoryUsage` around save/restore (not measured yet) | peak < 2.5× DB |
| O5 bundle/startup | separate (bundle size, not this harness) | — |

## History

- **2026-12-20 (O0):** harness created (`tests/perf/dbScale.test.ts`,
  `tests/perf/helpers/*`); baseline recorded above. No optimization applied.

# Project status - handoff

> Last updated 2026-12-10, after `v2.43.15`. Read this first when picking the
> project up on another machine: it names what is done, what is next, and what
> is waiting on a decision.

## Where the project stands

- **Released**: `v2.43.15` (installer + update manifest on GitHub Releases / gh-pages).
- **Master**: everything below is merged and pushed; the working tree carries
  only two local items (see "Local-only" at the end).
- **Verification**: `npm test` (1979 passing, 4 skipped), `cargo test --lib`
  (49 passing), `npm run lint` (strict tsc + design guards),
  `node scripts/contrast-audit.mjs` (179 graded pairings pass both themes).

## Done recently

**Print pipeline** - deterministic row-count pagination, closing block on its
own sheet, A4 `@page` from the live print settings, WebView2 margins matched to
`@page`, live paper/margin controls in the statement band, clinic+period PDF
names, "Open folder" after save, screen-only `content-visibility`.

**Account summary** - signed movement rows, net-movement bridge, Dr/Cr on the
amounts, advance row with its own tick, advance wallet memo, screen-reader
caption; then detail levels (Simple / Standard / Detailed) with a single
picker entry and one combined Adjustments row.

**Dashboard** - Revenue panel scoped to one window (current month), archived
cases out of the In-Production/Deliveries/attention counts, booking-day
attribution, credit-noted balances no longer shown as owed.

**Ledger & Insights** - write-offs treated as credits, voided invoices
excluded, 2dp money only when paisa exists, person filter on day-exact
statements, statement totals row corrected, opening balance in-window prints
as an opening, `created_at` before the rewritten `issue_date` at every
ordering site, NaN advance balance guarded.

**Security** - two read-only audits (Rust trust boundary, web app) and the
fixes that followed: provider keys pinned to their real hosts in Rust,
downgrade installs refused, update-download redirect re-check, backup-name and
UNC path escapes closed, export/PDF writes confined away from app files,
hot-patch channel disabled (unregistered Rust command too), case modals behind
the module gate, session restore honours `is_active`, PBKDF2 600k with
rehash-on-login, admin guards inside user management, staged installer in a
fresh `CREATE_NEW` dir, CSP trimmed, persistent shared attempt limiting,
DPAPI-sealed provider keys, sessionless backups, least-privilege capabilities,
Jarvis settings tab gated, browser cross-tab writer lock, journal builders
refuse unbalanced journals.

**Sessions** - the database stores only `sha256(token)`; restore is async
behind a boot splash; legacy raw rows are dropped at boot.

**Expenses** - Record Entry / Reports split; the report is a General-Ledger
shaped ledger (head filter, running balance, totals); Cash Book over both money
flows; all three reports produce their PDF from the app's own engine with
`Page X of Y`; voucher-style entry form; report date/search window;
recurring expenses materialise at boot.

**Guards** - every migration pinned by hash (`migration-golden.json`),
pre-commit lint hook, golden print fixture covering statement / invoice /
receipt / job slip.

## Next, in priority order

1. **Database encryption at rest - login-derived key (DECIDED).**
   Not started. It is a project, not a tweak:
   - one random database key, sealed per user with a key derived from their
     password (re-wrap on password change);
   - a small plaintext auth index so the login screen can verify a password
     before the database can be opened;
   - encrypt the snapshot file and the `.dentalbackup` payloads;
   - migrate the existing plaintext file;
   - remove auto-login / session restore (a consequence the user accepted:
     a forgotten password means no data access).
2. **App-data directory ACL** (Phase 4's last small item).
3. **CI wiring** - blocked: needs `gh auth refresh -s workflow`. The prepared
   `ci.yml` change (golden print test, `audit:inline-bg`, full Playwright) is
   uncommitted on the developer machine; once the token has the scope, commit
   and push it.
4. **Backup → restore → undo E2E spec** (the plan exists in the audit).
5. **Expenses leftovers** - a "Paid to" party field on the voucher (needs a
   migration), voucher-number grouping in the Cash Book, per-report Excel
   export.
6. **Hercules (testzeus-hercules)** - the repo is a QA agent, NOT an agent
   skill (no SKILL.md). Decision needed: install as a tool, wrap it in a real
   skill, or the user meant a different repo.

## Decisions already made

- Hot patches: **off** in production until the channel is rebuilt with signed
  manifests.
- Code signing: **none** for now (SmartScreen "Run anyway" documented in the
  smoke checklist).
- Database encryption: **login-derived key** (see above).
- Expenses do **not** post into the clinic receivable General Ledger; the Cash
  Book covers money in/out instead.

## Local-only (not on origin)

- `.github/workflows/ci.yml` - the prepared CI change, uncommitted because the
  GitHub token lacks the `workflow` scope.
- `scripts/print_probe.mjs` - untracked helper, not yet decided.

## Gotchas for the next session

- The dev server on :3000 can go stale and serve old modules (it produced a
  phantom `revenueRange is not defined`). If the app errors oddly, restart
  `npm run dev` / `tauri dev` before debugging the code.
- Background preview processes started from an agent shell can be reaped; the
  reliable way is a detached `Start-Process` of `npm run tauri:dev`.
- PBKDF2 runs at 600k iterations: auth-heavy tests are slow and the suite's
  test timeout is 30 s for that reason.
- Pushing tags with the current token works; pushing workflow files does not.

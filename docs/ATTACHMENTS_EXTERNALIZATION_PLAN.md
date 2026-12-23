# Attachments outside SQLite — migration and rollback plan

- **Date:** 2026-12-23
- **Status:** phases 1-3 implemented in v2.48.14 (see section 10).
- **Goal:** move attachment file bytes out of the SQLite `attachments.data_url`
  column into a blob store, so the database, every save, every snapshot and
  every backup stop carrying most of their bytes.
- **Related:** `docs/OPTIMIZATION_PLAN.md` (O3 item 7, CASE-15),
  `docs/PERF-JOURNAL.md`.

## 1. What is true today

- Attachment bytes live as base64 data URLs in `attachments.data_url`.
- Base64 adds ~33% to every file. Attachments are mostly already-compressed
  images/PDF/DICOM, so gzip does not help them.
- In the 46 MB harness fixture, 1,000 attachments of ~40 KB are the reason the
  database is 46 MB. Removing them leaves a database of a few MB.
- The same bytes are rewritten on every full save and carried in every backup
  package.
- Rows already carry `size_bytes`, `checksum`, `mime_type`, `storage_path`; the
  UI mirror (`CaseAttachment`) needs a `file_url` data URL to preview and
  download.
- Hydration of attachments is already deferred to after first paint
  (`AppContext` deferred hydration effect) and sync is gated on
  `caseAttachments` changing (`syncCore`).

## 2. Target shape

- **Metadata stays in SQLite** (`attachments` table: id, entity, filename,
  mime, size, checksum, blob_ref, …). No base64 in the database.
- **Blob bytes live in an external store**, keyed by SHA-256 of the raw bytes:
  - store: IndexedDB database `dsw_attachments`, object store `blobs`
    (`key = sha256`, `value = Uint8Array`). This works in the browser build and
    in the desktop WebView2 build without new Rust commands.
  - When encryption at rest is on, each blob is sealed with the session data
    key (`DENTALDB1` envelope) before it is written. A locked session cannot
    read blobs.
- **Content-addressed, so identical files are stored once.**
- **UI mirror unchanged during this phase:** hydration reads the blobs and
  rebuilds `file_url` data URLs, so previews, print and voice tools keep
  working. Memory is not reduced in this phase; DB, save, snapshot and backup
  size are.

## 3. Schema change (migration 048)

Add nullable column `attachments.blob_ref TEXT` and an index
`idx_attach_blob_ref(blob_ref)`.

- Do NOT drop `data_url` in the migration. Old rows keep it until the
  externalizer has copied and verified their blob.
- `schema_version` goes to 48. Older app builds refuse the newer database with
  the existing upgrade message; this is the downgrade guard.
- The migration is pinned in `migration-golden.json` like every other one.

## 4. Migration steps (one-time, resumable)

1. **Safety copy first.** Before changing any row, write an automatic v2
   format backup (`.dentalbackup`) of the whole database into the local
   attachment/backup folder. Keep it and record `attachments_externalized_at`
   only after the last row is done. Do not prune this copy in this release.
2. **Externalizer runs at boot after unlock, before deferred hydration.**
   It selects rows where `blob_ref IS NULL AND data_url IS NOT NULL` and
   processes them in batches.
3. For each row:
   - decode the data URL to bytes; compute `sha256`;
   - if at-rest is on, seal the bytes with the session key;
   - write to the blob store under the hash (skip if already present);
   - read the blob back and compare its hash/size (and decrypt check when
     sealed);
   - in a DB transaction: set `blob_ref = hash`, `checksum = hash`,
     `data_url = NULL`.
4. If the app stops mid-run, untouched rows still have `data_url`; finished
   rows have `blob_ref`. The loader reads whichever is present. The next boot
   resumes with the remaining rows.
5. After all rows are done: `VACUUM` (compact), save the snapshot, set
   `attachments_externalized_at`. This is when the file shrinks.
6. Until step 5 finishes, every row keeps a working copy (either `data_url` or
   a verified blob), so a crash or power loss cannot lose a file.

### Loader rules

- Row has `data_url` → use it (legacy or interrupted migration).
- Row has `blob_ref` → load from the blob store, decrypt when sealed, build the
  data URL.
- Row has neither / blob missing → keep the metadata row, show an empty file
  and flag it in the integrity check. Never drop the row.
- Hydration becomes async (the deferred effect already is in the right place).
  A generation counter prevents a late load from overwriting a newer state.

### New uploads, deletes, sync

- Upload: store the blob first (verify), attach `blob_ref` to the mirror item,
  then add it to React state. `file_url` stays for the current session.
- `syncCore` writes `blob_ref` and an empty `data_url` for new rows; rows with
  legacy `data_url` are not touched until externalized.
- Delete: remove the row; blob garbage collection (idle) removes blobs no row
  references.
- The existing `case_attachments` sync gate and attachments raw rebuild stay.

## 5. Backup and restore

- A backup must stay a complete restore seed. The database package alone no
  longer contains files.
- **Format v3** adds an optional `blobs` section: `{ sha256: base64(sealed-or-raw blob) }`
  and a `blobs_total_bytes` manifest field.
- Export offers **"Include attachments"** (default ON). A backup without
  attachments is tiny and fast, but restoring it shows empty files where the
  blobs were missing; the UI must say this before export and before restore.
- Restore writes the `blobs` section into the store (verify each hash) before
  swapping the database. Missing blobs are reported, not silently ignored.
- Old v1/v2 packages still restore: their attachments are still inside the
  database, and the externalizer moves them out on the first boot after
  restore.

## 6. Rollback

Three levels:

1. **Per-row failure during migration:** the row still has `data_url` until
   its blob is verified. Stop the run; the app keeps working on the old rows.
2. **Reverse migration (`internalizeAttachments`):** read every row with
   `blob_ref`, decrypt the blob, write it back to `data_url`, clear `blob_ref`,
   then `VACUUM`. Gets a database that old builds can read, without restoring a
   backup.
3. **Full rollback (downgrade to a build before migration 048):** older builds
   cannot open schema 48. Restore the automatic pre-externalization backup from
   step 4.1 (it is the complete pre-change database), or run the reverse
   migration on the latest build first.

No rollback path deletes the pre-externalization backup until a later release
after the feature has booted cleanly several times.

## 7. Recovery startup for a machine holding an encrypted file

A minimal recovery panel at boot, shown **only** when the normal database path
fails or is not a database and a recovery file is present (for example the
app-data folder contains a `.dentalbackup`, or a `DENTALDB1` file that is not
the live snapshot):

1. Name the file it found and ask for a username and password listed in the
   file's manifest (`auth_index`).
2. Decrypt, verify checksum/quick_check, restore into the live database, and
   reload.
3. If attachment externalization is enabled, run the externalizer right after
   the restore so the database shrinks to metadata size.
4. Optional checkbox: "Do not carry attachments" — restores metadata and drops
   the attachment bytes to reclaim space (explicit warning that files will be
   unavailable).

Normal boots never show this panel.

## 8. Verification and measurement

- Unit tests: externalizer (resume after interruption, hash mismatch stops,
  encrypted and plain stores), loader fallback rules, reverse migration,
  backup v3 with and without blobs, v1/v2 restore compatibility.
- Integrity check: missing blob reported per row.
- Perf harness: raw DB size, save time, IndexedDB snapshot, backup package,
  restore. Targets: DB and save drop by most of their size; backup without
  attachments under a few MB; full backup stays complete.
- A migration test starts from a v47 database with data URLs, runs the
  externalizer, asserts rows have `blob_ref`, `data_url` NULL, DB shrinks, and
  reverse migration restores the data URLs.

## 9. Delivery order

| Phase | Content | Gate |
|---|---|---|
| 0 | This plan | review |
| 1 | blob store, migration 048, externalizer, async hydration, reverse migration, integrity check | unit + migration tests, `tsc`/lint |
| 2 | backup v3 with blob section and "include attachments" option; restore writes blobs | backup/restore suites, old-package restore test |
| 3 | boot recovery panel for encrypted/missing database files | boot-failure tests |
| 4 | measurement in `PERF-JOURNAL.md` and release | full gate + CI |

Each phase ships behind tests and can be reverted independently.

## 10. What shipped in v2.48.14

- **Phase 1:** `src/db/attachmentStore.ts` (IndexedDB store `dsw_attachments` /
  `blobs`, keyed by SHA-256, sealed with the session key when at-rest is on),
  migration 048 (`attachments.blob_ref` + index), resumable externalizer at the
  first deferred hydration, async loader (`attachmentRowsToMirror`), reverse
  migration (`internalizeAttachments`), idle blob garbage collection, and the
  integrity finding "Attachment payload references".
  - Deviation from 4.1: no extra `.dentalbackup` is written at boot. Desktop
    boot already writes the pre-migration copy before migration 048 runs, and
    every untouched row keeps its `data_url`, so the migration itself is
    reversible per row and with `internalizeAttachments`.
- **Phase 2:** backup format v3 (`blobs` map keyed by `blob_ref`,
  `attachments_included`, `blobs_total_bytes`), Export checkbox "Include
  attachment files" (default on), validate/verify checks for the blob section,
  and restore writing verified blobs into the store before the database swap.
  A missing blob restores the metadata row and is reported as
  `attachmentsMissing`. Old v1/v2 packages still restore; inline attachments are
  externalized on the first boot after restore.
  Also fixed: a plaintext gzip backup used to record its checksum over the
  gzip bytes while validation hashed the decompressed bytes.
- **Phase 3:** Rust command `recovery_backup_find` (newest `*.dentalbackup` in
  the app-data folder or its `backups` folder, up to 256 MB) and the boot
  failure screen: only on a failed desktop boot, an encrypted backup found
  there opens the username/password prompt directly.
- **Phase 4:** release v2.48.14; tests cover externalize, hydrate, missing blob,
  legacy inline fallback, sealed blobs, reverse migration, GC, v3 backup with
  and without files, tampered/malformed blob section, and old v2 restore.

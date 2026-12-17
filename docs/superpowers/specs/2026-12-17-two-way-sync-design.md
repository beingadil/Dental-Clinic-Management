# Two-way sync between laptops (change-log merge) - design

- Date: 2026-12-17
- Status: approved by the operator (LWW chosen; all business data in scope)
- Transport: Google Drive (`_sync` folder, sealed OAuth token - same as cloud backups)

## Problem

Two laptops both edit the clinic database. The current backup/restore is a
whole-file replace: restoring the other laptop's backup wipes local work.
We want the two databases to CONVERGE without a full wipe.

## Decisions (from the operator)

- Same-row conflict: **last write wins (LWW)**, with the losing version kept in
  an archive so a mistaken overwrite stays recoverable.
- Scope: **all business data** (cases, clinics, invoices, payments, advances,
  adjustments, expenses, notes, catalog, users/roles with care).
- Explicit Restore remains the "replace everything" tool; Sync never deletes
  rows it did not know about.

## Data model (migration 040)

- `sync_meta(key TEXT PRIMARY KEY, value TEXT)` - holds `device_id` (random,
  generated once per install) and `last_export_seq`.
- `__sync_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL,
  row_id TEXT NOT NULL, op TEXT NOT NULL CHECK (op IN ('insert','update','delete')),
  origin_device TEXT NOT NULL, changed_at TEXT NOT NULL)` - for a delete the
  entry IS the tombstone; for insert/update the payload is read from the live
  row at export time (LWW keeps only the latest state anyway).
- `sync_peers(peer_device_id TEXT PRIMARY KEY, applied_through_seq INTEGER NOT NULL)`.
- `sync_archive(table_name, row_id, loser_json, winner_json, origin_device, at)`
  - the conflict log the UI reads.
- One trigger pair (`AFTER INSERT`, `AFTER UPDATE`, `AFTER DELETE`) per synced
  table writes to `__sync_log`. Excluded: `sessions`, `schema_migrations`,
  `__sync_log`, `sync_*`.

## Flow

1. **Record** - triggers log every change with this device as origin. No
   repository code can forget.
2. **Export** - take log rows with `seq > last_export_seq`, name the package
   `{deviceId}-{from}-{to}.dsync`, seal it with the clinic keyring (same
   sealing as `.dentalbackup`), upload to `_sync`, and only then advance
   `last_export_seq`. One package = one contiguous range.
3. **Apply** - for each package not yet in `sync_peers`: decrypt, apply every
   change in ONE transaction, then record `applied_through_seq`.
   - insert: insert when absent.
   - update: LWW by `changed_at`; the loser goes to `sync_archive`.
   - delete: applies only when the tombstone is newer than the local row's last
     change.
   - entries whose `origin_device` is the destination peer are never sent back
     (no echo).
4. **Money safety within LWW** - ids are per-device UUIDs so a same-row edit is
   rare and always archived; the existing `-D2` number healer runs during
   apply, so document numbers never collide.
5. **Cadence** - auto on reconnect, after a debounced local change, and a
   manual "Sync now".
6. **Retention** - a package is pruned only after every peer has applied it
   (manifest), so retention can never delete the other laptop's history.

## UI

Settings -> Database & Backup: a **Sync** card (last sync, pending changes,
conflicts) and a read-only **Conflict Log** with "restore this version".

## Testing

Two in-memory databases plus a fake transport: insert on A appears on B; both
edit -> LWW and archive; delete propagates and cannot resurrect; replay is a
no-op; sealed package round-trip; no echo. Then the full suite and lint.

## Phases

- **A** - log + device id + triggers + export/apply of inserts only (safe: only adds).
- **B** - updates with LWW + archive + Conflict Log UI.
- **C** - deletes/tombstones + Drive manifest/retention.
- **D** - auto cadence wiring.

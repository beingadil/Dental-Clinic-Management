use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
#[cfg(windows)]
pub mod pdf_save;
pub mod file_export;
pub mod dir_guard;
pub mod native_db;
mod app_patch;
pub mod jarvis_ai;
pub mod gdrive_backup;
pub use app_patch::apply_app_patch;
#[cfg(windows)]
use winreg::enums::HKEY_CURRENT_USER;
#[cfg(windows)]
use winreg::RegKey;

/// The single real SQLite database file used by the desktop build.
/// The web engine (sql.js) exports/imports these exact bytes, so the
/// file format is identical between browser and desktop builds.
/// The Rust side intentionally does NOT hold an open connection — the
/// webview engine owns the data; here we only manage the file safely.
struct DbState {
    path: Mutex<Option<PathBuf>>,
    /// Outcome of the most recent database save attempt in this process:
    /// `None` before the first save. `update_apply` refuses to exit while it
    /// is `Some(false)`.
    last_save_ok: Mutex<Option<bool>>,
}

#[derive(Serialize)]
struct DbLoadResult {
    path: String,
    existed: bool,
    /// True when the on-disk file is the sealed-at-rest envelope (DENTALDB1).
    /// The frontend uses this to show the unlock screen WITHOUT loading the
    /// whole file into the WebView2 JS heap first (a large DB would OOM/crash).
    sealed: bool,
    /// Size of the database file in bytes. The chunked reader preallocates one
    /// buffer of this size, so a load keeps ~1x the file in memory instead of
    /// holding all chunks plus the joined copy (2x).
    bytes: u64,
}

#[derive(Serialize)]
struct SaveResult {
    path: String,
    bytes: usize,
}

/// Directory entries for the auto-backup rotation UI (name + modified time).
#[derive(Serialize)]
struct BackupFileInfo {
    name: String,
    modified: String,
}

/// Whether `name` is one of the rotation backups `db_backup_file` writes:
/// `{stem}.sqlite.YYYYMMDD-HHMMSS.bak`. Anything else beside the database -
/// above all the `{stem}.sqlite.pre-update-…bak` safety copy - must never be
/// deletable through the rotation command.
fn is_rotation_backup_name(name: &str, stem: &str) -> bool {
    let prefix = format!("{stem}.sqlite.");
    let Some(stamp) = name.strip_prefix(&prefix).and_then(|n| n.strip_suffix(".bak")) else {
        return false;
    };
    // `chrono_like_stamp` is exactly YYYYMMDD-HHMMSS.
    let bytes = stamp.as_bytes();
    bytes.len() == 15
        && bytes[8] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| i == 8 || b.is_ascii_digit())
}

/// Whether `name` is a derivative copy of the database that a factory reset
/// may delete: the rotation backups `db_backup_file` writes, the updater's
/// pre-update safety copies, half-written temp files, and the pre-migration
/// copy. The live database itself (`{stem}.sqlite`) and its `-wal`/`-journal`
/// sidecars never match.
fn is_purgeable_backup_name(name: &str, stem: &str) -> bool {
    let prefix = format!("{stem}.sqlite.");
    let Some(rest) = name.strip_prefix(&prefix) else {
        return false;
    };
    rest.ends_with(".bak")
        || rest.ends_with(".bak.tmp")
        || rest == "premigration"
        || rest == "premigration.tmp"
}

/// Deletes every derivative copy of the database beside it and returns how
/// many files were removed. Confined to the database directory: only names
/// starting with the database's own file stem are considered.
fn purge_backup_files(dir: &std::path::Path, stem: &str) -> usize {
    let mut removed = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let is_file = e.file_type().map(|t| t.is_file()).unwrap_or(false);
            if is_file && is_purgeable_backup_name(&name, stem) && fs::remove_file(e.path()).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// Lists the automatic `.bak` rotation files next to the database.
#[tauri::command]
fn backup_list(state: State<DbState>) -> Result<Vec<BackupFileInfo>, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let dir = path.parent().ok_or_else(|| "no parent dir".to_string())?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dental_solutions");
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if is_rotation_backup_name(&name, stem) {
                let modified = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .map(|t| {
                        let secs = t
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        format!("{secs}")
                    })
                    .unwrap_or_default();
                out.push(BackupFileInfo { name, modified });
            }
        }
    }
    Ok(out)
}

/// Deletes one automatic backup file by name (rotation only).
#[tauri::command]
fn backup_delete(state: State<DbState>, name: String) -> Result<(), String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let dir = path.parent().ok_or_else(|| "no parent dir".to_string())?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dental_solutions");
    /* Refuse anything that isn't a plain .bak file name. The component check
       also rejects drive-relative names ("C:victim.bak"): Windows'
       PathBuf::push replaces the base for a prefixed path, so the join below
       could otherwise leave the backup directory. */
    if name.contains('\\')
        || name.contains('/')
        || name.contains(':')
        || name.contains("..")
        || !is_rotation_backup_name(&name, stem)
        || std::path::Path::new(&name).file_name().and_then(|n| n.to_str()) != Some(name.as_str())
    {
        return Err("invalid backup file name".to_string());
    }
    let target = dir.join(&name);
    if !target.is_file() {
        return Err("backup file not found".to_string());
    }
    fs::remove_file(target).map_err(|e| format!("delete failed: {e}"))
}

/// Deletes the desktop `.bak` (and pre-migration) copies of the database.
/// Called by the factory reset: those files are full copies of the clinic
/// being erased, so leaving them keeps the previous data recoverable.
#[tauri::command]
fn backup_purge_all(state: State<DbState>) -> Result<usize, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let dir = path.parent().ok_or_else(|| "no parent dir".to_string())?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dental_solutions");
    Ok(purge_backup_files(dir, stem))
}

/// Resolves the one database file this app is allowed to touch.
///
/// There is deliberately no caller-supplied override. `Connection::open`
/// CREATES a missing file, so a `path` argument was an arbitrary-file-write
/// primitive handed to the webview, and nothing in `src/` ever passed one —
/// `loadSnapshot` calls `db_load({})` and the restore flow reads the chosen
/// `.dentalbackup` through the webview file input and writes the bytes back
/// through `db_save_bytes`, which still targets this same path. Restoring a
/// backup therefore never needed a path override, and re-introducing one
/// would only widen the attack surface.
/// A `.dentalbackup` file found for the boot recovery panel.
#[derive(serde::Serialize)]
struct RecoveryBackupFile {
    name: String,
    path: String,
    text: String,
}

/// Finds the newest `.dentalbackup` file in the app data folder (and its
/// `backups` subfolder), up to 256 MB. Used only when normal boot failed: the
/// webview shows a decrypt prompt for it instead of a dead-end error screen.
#[tauri::command(async)]
fn recovery_backup_find(app: AppHandle) -> Result<Option<RecoveryBackupFile>, String> {
    const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    let mut candidates: Vec<(std::time::SystemTime, std::path::PathBuf)> = Vec::new();
    for folder in [dir.clone(), dir.join("backups")] {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let is_file = e.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file || !name.to_ascii_lowercase().ends_with(".dentalbackup") {
                continue;
            }
            if let Ok(meta) = e.metadata() {
                if meta.len() <= MAX_BACKUP_BYTES {
                    candidates.push((meta.modified().unwrap_or(std::time::UNIX_EPOCH), e.path()));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    let Some((_, path)) = candidates.into_iter().next() else {
        return Ok(None);
    };
    let text = fs::read_to_string(&path).map_err(|e| format!("cannot read backup file: {e}"))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    Ok(Some(RecoveryBackupFile {
        name,
        path: path.to_string_lossy().to_string(),
        text,
    }))
}

fn resolve_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    /* The database, the sealed provider keys and the staged installer live
       here: replace the inherited ACL with one that names only this user
       (plus SYSTEM and Administrators) before anything is written into it. */
    dir_guard::harden_private_dir(&dir)?;
    Ok(dir.join("dental_solutions.sqlite"))
}

/// True when `path` is a COMPLETE, structurally sound SQLite database.
///
/// The magic alone proves nothing: SQLite writes page 1 first, so a
/// half-written file starts with the same 16 bytes. The header's page size
/// and page count must match the file length, and `quick_check` (read-only,
/// no writes) verifies every page.
fn is_complete_sqlite_file(path: &std::path::Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 100];
    if f.read_exact(&mut head).is_err() || &head[..16] != b"SQLite format 3\0" {
        return false;
    }
    let page_size = match u16::from_be_bytes([head[16], head[17]]) {
        1 => 65536u64, // 1 encodes the 64 KiB page
        n => n as u64,
    };
    let page_count = u32::from_be_bytes([head[28], head[29], head[30], head[31]]) as u64;
    let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    // Older SQLite versions left the page count at 0; quick_check covers those.
    if page_count > 0 && len != page_size * page_count {
        return false;
    }
    match Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn
            .query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
            .map(|verdict| verdict == "ok")
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// Recovers a database left as `dental_solutions.sqlite.tmp`.
///
/// `db_save_bytes` writes the temp file completely and fsyncs it BEFORE the
/// rename, so a lingering tmp is the LAST ATTEMPTED SAVE - by construction
/// newer than the main file, not staler. It is promoted when the main file is
/// missing/empty or older, and only after its payload is proven complete: a
/// plaintext file through `is_complete_sqlite_file` (a crash mid-write leaves
/// a valid-looking header), a sealed envelope through its framing - Rust
/// cannot decrypt `DENTALDB1`, the webview's AEAD check is the authority on
/// its contents. A main file that is newer always wins, and a rejected tmp is
/// left untouched so nothing is ever deleted on a guess.
fn recover_interrupted_save(db_path: &std::path::Path) -> Result<bool, String> {
    let tmp = db_path.with_extension("sqlite.tmp");
    if !tmp.is_file() {
        return Ok(false);
    }

    let main_len = match fs::metadata(db_path) {
        Ok(meta) => meta.len(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(format!("cannot inspect database file: {e}")),
    };
    if main_len > 0 {
        let main_time = fs::metadata(db_path).and_then(|m| m.modified()).ok();
        let tmp_time = fs::metadata(&tmp).and_then(|m| m.modified()).ok();
        let tmp_is_newer = matches!((main_time, tmp_time), (Some(m), Some(t)) if t >= m);
        // Unknown timestamps: never overwrite a real database on a guess.
        if !tmp_is_newer {
            return Ok(false);
        }
    }

    let complete = match db_file_payload_kind(&tmp) {
        Ok(Some(DbPayloadKind::Sealed)) => true,
        Ok(Some(DbPayloadKind::Sqlite)) => is_complete_sqlite_file(&tmp),
        // Missing/empty/garbage: not a finished save.
        _ => false,
    };
    if !complete {
        return Ok(false);
    }
    fs::rename(&tmp, db_path).map_err(|e| format!("cannot recover temp database: {e}"))?;
    Ok(true)
}

/// Every directory an export or saved PDF must never write into.
///
/// `app_data`/`app_local_data`/`exe_dir` belong to the installed app; the
/// updater's staging directory holds the staged installer, the receipt and the
/// update log, so a webview write there could forge updater state. Split from
/// `is_inside_app_dirs` so the root list is testable without an `AppHandle`.
fn protected_export_roots(
    app_data: Option<PathBuf>,
    app_local_data: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(p) = app_data {
        roots.push(p);
    }
    if let Some(p) = app_local_data {
        roots.push(p);
    }
    if let Some(p) = exe_dir {
        roots.push(p);
    }
    // The updater owns this directory on disk (staged installer, receipt,
    // log). `save_file_bytes` allowed `.json`/`.txt` writes into it, so a
    // webview could forge updater state or overwrite the update log.
    roots.push(staging_dir());
    roots
}

/// True when `target` is `root/…` for any root that still exists.
fn is_inside_roots(roots: &[PathBuf], target: &std::path::Path) -> bool {
    let Some(parent) = target.parent() else {
        return false;
    };
    let Ok(parent) = fs::canonicalize(parent) else {
        return false;
    };
    let full = parent.join(target.file_name().unwrap_or_default());
    roots
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok())
        .any(|root| full.starts_with(root))
}

/// True when `target` sits inside the app's own data or install directory.
///
/// Those trees belong to the app, not to the operator: the database, the
/// provider keys, the staged updater receipt and the compiled frontend live
/// there. An export or a saved PDF must never overwrite them - a webview that
/// could write `dist/index.html` or `jarvis-ai.json` turns a file save into
/// code execution or credential theft. The save dialogs still let the operator
/// choose any OTHER destination.
pub(crate) fn is_inside_app_dirs(app: &AppHandle, target: &std::path::Path) -> bool {
    let roots = protected_export_roots(
        app.path().app_data_dir().ok(),
        app.path().app_local_data_dir().ok(),
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.to_path_buf())),
    );
    is_inside_roots(&roots, target)
}

/// One-time v2 marker in `app_meta`: stores the unix timestamp (seconds) of the
/// newest backup inspected, so recovery never resurrects rows an operator
/// intentionally deleted after that point. (v1's boolean marker is ignored:
/// it was written when the live table held even one surviving row, which is
/// exactly how the client backup with 2 new rows skipped the 27 lost ones.)
const PRICING_RECOVERY_MARKER_V2: &str = "pricing_recovery_v2_done";
type PricingRow = (
    String, String, String, Option<String>, f64, f64, Option<f64>, Option<String>, String,
);

/// Recovery of custom clinic pricing lost by v2.48.26-29.
///
/// The L3 collection-sync gating deleted `lab_pricing_overrides` whenever
/// `labsChanged` was true while its re-insert loop ran only on
/// `caseTypesChanged || pricingOverridesChanged`. A lab edit could therefore
/// wipe every clinic's custom pricing and autosave the empty table.
///
/// Unlike v2.48.30's empty-table-only recovery, this MERGES missing rows from
/// verified `.bak` files (and a bundled last-resort seed) even when the live
/// table is non-empty: a client backup taken after the loss can already hold
/// newly created overrides, while the older ones still exist in pre-update
/// backups. `INSERT OR IGNORE` never clobbers a live row, and FK checks skip
/// rows whose lab or case type no longer exists. Runs inside `db_load` while
/// Rust owns the canonical file; failures are logged and never block boot.
fn restore_lost_pricing_overrides(conn: &mut Connection, db_path: &Path, seed_path: Option<PathBuf>) {
    let table_exists = |name: &str| -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [name],
            |r| r.get(0),
        )
        .unwrap_or(false)
    };
    if !table_exists("lab_pricing_overrides") || !table_exists("app_meta") {
        return;
    }
    let already_done: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM app_meta WHERE key = ?1)",
            [PRICING_RECOVERY_MARKER_V2],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if already_done {
        return;
    }

    let load_ids = |sql: &str| -> HashSet<String> {
        conn.prepare(sql)
            .and_then(|mut stmt| {
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<HashSet<String>, _>>()?;
                Ok(rows)
            })
            .unwrap_or_default()
    };
    let live_labs = load_ids("SELECT id FROM labs");
    let live_case_types = load_ids("SELECT id FROM case_types");
    if live_labs.is_empty() || live_case_types.is_empty() {
        mark_pricing_recovery(conn, "no-live-parents");
        return;
    }

    let Some(dir) = db_path.parent() else { return };
    let stem = db_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dental_solutions");
    let prefix = format!("{stem}.sqlite.");
    let mut backups: Vec<(PathBuf, i64)> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with(&prefix) && n.ends_with(".bak"))
                    .unwrap_or(false)
        })
        .map(|p| {
            let secs = fs::metadata(&p)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            (p, secs)
        })
        .collect();
    backups.sort_by_key(|(_, secs)| *secs);
    backups.reverse(); // newest verified backup first
    let newest_backup_secs = backups.first().map(|(_, s)| *s).unwrap_or(0);

    let mut candidates: Vec<PricingRow> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (backup, _) in backups.iter().take(30) {
        let Ok(src) = Connection::open_with_flags(backup, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
            continue;
        };
        let quick: String = match src.query_row("PRAGMA quick_check", [], |r| r.get(0)) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if quick != "ok" {
            continue;
        }
        let rows: Vec<PricingRow> = (|| -> Result<Vec<_>, rusqlite::Error> {
            let mut stmt = src.prepare(
                "SELECT id, lab_id, case_type_id, case_type_name, standard_price, custom_price,
                        discount_percentage, effective_date, created_at
                 FROM lab_pricing_overrides",
            )?;
            let iter = stmt.query_map([], |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
                    r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
                ))
            })?;
            iter.collect()
        })()
        .unwrap_or_default();
        drop(src);
        for row in rows {
            if seen.insert(row.0.clone()) {
                candidates.push(row);
            }
        }
    }

    // Last-resort seed for installations whose local `.bak` rotation no longer
    // contains the pre-loss rows (e.g. a client restored a post-loss backup).
    // Bundled read-only resource; FK checks below skip it entirely on any other
    // installation whose clinic IDs do not match.
    if let Some(path) = seed_path.filter(|p| p.is_file()) {
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                for entry in json.as_array().into_iter().flatten() {
                    let Some(row) = (|| -> Option<PricingRow> {
                        Some((
                            entry.get("id")?.as_str()?.to_string(),
                            entry.get("lab_id")?.as_str()?.to_string(),
                            entry.get("case_type_id")?.as_str()?.to_string(),
                            entry.get("case_type_name").and_then(|v| v.as_str()).map(str::to_string),
                            entry.get("standard_price")?.as_f64()?,
                            entry.get("custom_price")?.as_f64()?,
                            entry.get("discount_percentage").and_then(|v| v.as_f64()),
                            entry.get("effective_date").and_then(|v| v.as_str()).map(str::to_string),
                            entry.get("created_at")?.as_str()?.to_string(),
                        ))
                    })() else { continue };
                    if seen.insert(row.0.clone()) {
                        candidates.push(row);
                    }
                }
            }
        }
    }
    if candidates.is_empty() {
        mark_pricing_recovery(conn, &newest_backup_secs.to_string());
        return;
    }

    let Ok(tx) = conn.transaction() else { return };
    let mut restored = 0usize;
    {
        let Ok(mut ins) = tx.prepare(
            "INSERT OR IGNORE INTO lab_pricing_overrides
             (id, lab_id, case_type_id, case_type_name, standard_price, custom_price,
              discount_percentage, effective_date, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        ) else {
            return;
        };
        for row in candidates {
            if !live_labs.contains(&row.1) || !live_case_types.contains(&row.2) {
                continue;
            }
            if ins
                .execute(rusqlite::params![
                    row.0, row.1, row.2, row.3, row.4, row.5, row.6, row.7, row.8
                ])
                .is_ok()
            {
                restored += 1;
            }
        }
    }
    if tx.commit().is_err() {
        return;
    }
    mark_pricing_recovery(conn, &newest_backup_secs.to_string());
    eprintln!("[db] restored {restored} missing custom clinic pricing override(s)");
}

fn mark_pricing_recovery(conn: &Connection, value: &str) {
    let _ = conn.execute(
        "INSERT OR REPLACE INTO app_meta (key, value) VALUES (?1, ?2)",
        [PRICING_RECOVERY_MARKER_V2, value],
    );
}

/// Opens (creating if needed) the real SQLite file and remembers its path.
#[tauri::command]
fn db_load(app: AppHandle, state: State<DbState>) -> Result<DbLoadResult, String> {
    let db_path = resolve_db_path(&app)?;
    recover_interrupted_save(&db_path)?;
    let existed = db_path.exists();
    let plan = db_load_plan(&db_path)?;
    let sealed = matches!(plan, DbLoadPlan::Sealed);
    match plan {
        // Sealed at rest: decryption and authentication belong to the
        // webview. SQLite must never touch these bytes - a header rewrite or
        // a journal rollback would destroy the only copy. An empty leftover
        // holds nothing either: the webview reads it as "no snapshot".
        DbLoadPlan::Sealed | DbLoadPlan::NoSnapshot => {}
        // Plaintext (or a fresh install): validate + normalize the file
        // (creates it if missing, enables FK), then close - the sql.js
        // engine in the webview owns all SQL work.
        DbLoadPlan::Open => {
            let mut conn =
                Connection::open(&db_path).map_err(|e| format!("cannot open database file: {e}"))?;
            conn.pragma_update(None, "foreign_keys", "ON")
                .map_err(|e| e.to_string())?;
            let seed_path = app
                .path()
                .resource_dir()
                .ok()
                .map(|dir| dir.join("pricing-recovery.json"));
            restore_lost_pricing_overrides(&mut conn, &db_path, seed_path);
            drop(conn);
        }
    }

    let bytes = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    *state.path.lock().unwrap() = Some(db_path.clone());

    Ok(DbLoadResult {
        path: db_path.to_string_lossy().to_string(),
        existed,
        sealed,
        bytes,
    })
}

/// Returns the raw database file bytes for the sql.js engine.
// A raw `Response` (not a base64 String): the webview receives an ArrayBuffer
// directly, so a 13 MB database is not inflated to ~17 MB of text and decoded
// in JavaScript on every load.
// `async` runs the whole-file read on the thread pool instead of the main
// thread, so a large database does not freeze the UI.
#[tauri::command(async)]
fn db_read_bytes(state: State<'_, DbState>) -> Result<Response, String> {
    // Clone the path and release the lock before the I/O: on the thread pool
    // there is no reason to serialize every other command behind a disk read.
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let bytes = fs::read(&path).map_err(|e| format!("cannot read database file: {e}"))?;
    Ok(Response::new(bytes))
}

/// Reads a byte range of the database file, for chunked loading of large
/// sealed databases. The unlock path uses this so the whole sealed file is
/// never held in the WebView2 heap as one giant buffer; each chunk is small
/// enough to keep the unlock screen responsive.
#[tauri::command(async)]
fn db_read_bytes_range(
    state: State<'_, DbState>,
    offset: u64,
    length: usize,
) -> Result<Response, String> {
    use std::io::{Read, Seek, SeekFrom};
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let mut file = fs::File::open(&path)
        .map_err(|e| format!("cannot open database file: {e}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("cannot seek database file: {e}"))?;
    let mut buf = vec![0u8; length];
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("cannot read database file: {e}"))?;
    buf.truncate(n);
    Ok(Response::new(buf))
}

/// The two payload shapes the one database file may hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DbPayloadKind {
    /// A plaintext SQLite file - SQLite itself can validate it completely.
    Sqlite,
    /// The encrypted-at-rest envelope (`DENTALDB1`): only the webview can
    /// decrypt and authenticate it.
    Sealed,
}

/// Classifies a payload by its magic and minimum framing length.
///
/// `head` only needs the first bytes; `len` is the length of the whole
/// payload. `None` means the bytes cannot be either shape the app stores.
fn db_payload_kind(head: &[u8], len: usize) -> Option<DbPayloadKind> {
    const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";
    const SEALED_MAGIC: &[u8] = b"DENTALDB1";
    // Magic + 12-byte IV + AEAD tag + at least one ciphertext byte.
    const SEALED_MIN_LEN: usize = 8 + 12 + 16 + 1;
    if head.starts_with(SQLITE_MAGIC) {
        // Header + at least one page.
        return (len >= 512).then_some(DbPayloadKind::Sqlite);
    }
    if head.starts_with(SEALED_MAGIC) {
        return (len >= SEALED_MIN_LEN).then_some(DbPayloadKind::Sealed);
    }
    None
}

/// Whether `bytes` can be the database payload the webview sends: a plaintext
/// SQLite file or the encrypted-at-rest envelope (`DENTALDB1`). Rust cannot
/// decrypt the envelope; the webview's AEAD check remains the authority on its
/// contents. This only refuses payloads that cannot be either.
fn is_plausible_db_payload(bytes: &[u8]) -> bool {
    db_payload_kind(bytes, bytes.len()).is_some()
}

/// Classifies the database file on disk without opening it in SQLite.
///
/// `Ok(None)` is a file that does not exist yet (a fresh install). Anything
/// that is neither shape - empty, a truncated header, random bytes - is an
/// error: handing such a file to `Connection::open` would let SQLite treat
/// bytes it does not own as a database. Only the first 16 bytes are read, so
/// this costs the same for a 1 KB and a 1 GB file.
fn db_file_payload_kind(path: &std::path::Path) -> Result<Option<DbPayloadKind>, String> {
    use std::io::Read;
    let f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read database file: {e}")),
    };
    let len = f.metadata().map(|m| m.len() as usize).unwrap_or(0);
    let mut head = Vec::with_capacity(16);
    f.take(16)
        .read_to_end(&mut head)
        .map_err(|e| format!("cannot read database file: {e}"))?;
    db_payload_kind(&head, len).map(Some).ok_or_else(|| {
        "the database file is neither a SQLite database nor a sealed snapshot".to_string()
    })
}

/// What boot should do with the database file, decided from its header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DbLoadPlan {
    /// Missing or plaintext SQLite: let SQLite open it (creating a missing file).
    Open,
    /// The sealed envelope: only the webview can decrypt it.
    Sealed,
    /// A zero-byte leftover: no snapshot to open, nothing to protect.
    NoSnapshot,
}

/// Classifies the database file for [`db_load`] without opening it in SQLite.
///
/// A 0-byte file holds nothing to protect: SQLite leaves one behind when
/// db_load ran but no save ever landed, and refusing it would leave the app
/// unbootable with no restore UI reachable. A sealed envelope must never reach
/// SQLite, which would rewrite a header it cannot understand. Anything that is
/// neither shape is refused with restore guidance: the file cannot be a
/// database this app wrote, and opening it would let SQLite treat bytes it
/// does not own as one.
fn db_load_plan(path: &std::path::Path) -> Result<DbLoadPlan, String> {
    if fs::metadata(path).map(|m| m.len() == 0).unwrap_or(false) {
        return Ok(DbLoadPlan::NoSnapshot);
    }
    match db_file_payload_kind(path) {
        Ok(Some(DbPayloadKind::Sealed)) => Ok(DbLoadPlan::Sealed),
        Ok(Some(DbPayloadKind::Sqlite)) | Ok(None) => Ok(DbLoadPlan::Open),
        Err(e) => Err(format!(
            "{e}. Restore a backup (.dentalbackup) or move the file aside to start \
             with an empty database, then retry."
        )),
    }
}

/// Durably writes engine bytes to the real file (atomic tmp + replace + fsync).
///
/// Separated from the command so the failure paths can be tested on a real
/// path without Tauri state. `bytes` is either a plaintext SQLite file or the
/// encrypted-at-rest envelope (`DENTALDB1`); anything else is refused rather
/// than allowed to overwrite a good database.
fn save_db_bytes_to(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if !is_plausible_db_payload(bytes) {
        return Err(
            "refusing to save bytes that are neither a SQLite database nor a sealed snapshot"
                .to_string(),
        );
    }
    // The clinic database must never be world-readable: restrict the directory
    // before the first byte lands (idempotent; also covers callers that did not
    // come through resolve_db_path).
    if let Some(dir) = path.parent() {
        dir_guard::harden_private_dir(dir)?;
    }
    let tmp = path.with_extension("sqlite.tmp");
    // Write to the temp file first, cleaning it up on ANY error so a
    // half-written .tmp never lingers in the app data directory.
    {
        let mut f = dir_guard::create_private_file(&tmp).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("cannot create temp file: {e}")
        })?;
        if let Err(e) = f.write_all(bytes) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("cannot write temp file: {e}"));
        }
        if let Err(e) = f.sync_all() {
            let _ = fs::remove_file(&tmp);
            return Err(format!("cannot flush temp file: {e}"));
        }
    }
    // Atomic replace: rename over the live file — the DB never exists in a
    // half-written state (Windows rename uses MOVEFILE_REPLACE_EXISTING).
    // If the filesystem refuses the overwrite (e.g. an antivirus scanner
    // briefly holding the target), rotate the live file to `.prev` instead of
    // deleting it: the old database must never be the price of a failed save.
    if fs::rename(&tmp, path).is_err() {
        let prev = path.with_extension("sqlite.prev");
        if path.exists() {
            let _ = fs::remove_file(&prev);
            fs::rename(path, &prev)
                .map_err(|e| format!("cannot move the live database aside: {e}"))?;
        }
        if let Err(e) = fs::rename(&tmp, path) {
            // Put the old database back if it is missing, and leave the new
            // save under its temp name so recovery can still find it.
            if !path.exists() && prev.exists() {
                let _ = fs::rename(&prev, path);
            }
            return Err(format!("cannot finalize database file: {e}"));
        }
        let _ = fs::remove_file(&prev);
    }
    Ok(())
}

// `async`: the whole-file write and the fsync are blocking work that must not
// run on the main thread between UI events. The bytes arrive as the raw IPC
// body (an ArrayBuffer from the webview), with a base64 JSON fallback.
#[tauri::command(async)]
fn db_save_bytes(state: State<'_, DbState>, request: Request<'_>) -> Result<SaveResult, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };

    // Borrow the raw body straight from the request instead of cloning the
    // whole database: a 50 MB DB would otherwise double in memory every save.
    let decoded: Vec<u8>;
    let bytes: &[u8] = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        /* Fallback shape: the webview sent a JSON payload with base64. Kept
           so an older/failed raw path can never lose a save. */
        InvokeBody::Json(value) => {
            let b64 = value
                .get("bytesB64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "db_save_bytes expects raw bytes or { bytesB64 }".to_string())?;
            decoded = base64_decode(b64)?;
            &decoded
        }
        _ => return Err("db_save_bytes expects raw bytes".to_string()),
    };
    let saved = save_db_bytes_to(&path, bytes);
    // Remember the outcome: update_apply must not exit the app on top of an
    // unflushed database (flushNow() in the webview swallows this error).
    *state.last_save_ok.lock().unwrap() = Some(saved.is_ok());
    saved?;

    Ok(SaveResult {
        path: path.to_string_lossy().to_string(),
        bytes: bytes.len(),
    })
}

/// The plaintext auth index beside the database: per-user WRAPPED data keys
/// and salts. It is not secret - it is useless without a password - but it
/// must live with the database so a restore carries both.
#[tauri::command]
fn auth_index_load(app: AppHandle) -> Result<Option<String>, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    let path = dir.join("auth-index.json");
    if !path.is_file() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("cannot read the auth index: {e}"))
}

/// Replaces the auth index atomically: a crash mid-write must never leave a
/// half-written index that no password could parse.
#[tauri::command]
fn auth_index_save(app: AppHandle, text: String) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    dir_guard::harden_private_dir(&dir)?;
    let path = dir.join("auth-index.json");
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = dir_guard::create_private_file(&tmp)
            .map_err(|e| format!("cannot write the auth index: {e}"))?;
        f.write_all(text.as_bytes())
            .map_err(|e| format!("cannot write the auth index: {e}"))?;
    }
    fs::rename(&tmp, &path).map_err(|e| format!("cannot replace the auth index: {e}"))
}

/// Copies `src` to `target` through `tmp`, fsyncing the copy before the rename.
///
/// `fs::copy` alone can return before the bytes reach the disk: a power loss
/// right after the rename would leave a "backup" that looks complete but is
/// not. The tmp file is removed on ANY error so a half-copy never lingers.
fn copy_file_durably(
    src: &std::path::Path,
    tmp: &std::path::Path,
    target: &std::path::Path,
    what: &str,
) -> Result<(), String> {
    let fail = |e: std::io::Error| {
        let _ = fs::remove_file(tmp);
        format!("{what} failed: {e}")
    };
    fs::copy(src, tmp).map_err(fail)?;
    // Open for write: on Windows FlushFileBuffers (sync_all) needs a writable
    // handle, so a read-only File::open could not flush the copy to disk.
    fs::OpenOptions::new()
        .write(true)
        .open(tmp)
        .and_then(|f| f.sync_all())
        .map_err(fail)?;
    fs::rename(tmp, target).map_err(fail)
}

/// Copies the live database file to a timestamped backup next to it.
// `async`: copying (and fsyncing) the whole database file is blocking work.
#[tauri::command(async)]
fn db_backup_file(state: State<'_, DbState>) -> Result<String, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };

    // The target is always beside the database, for the same reason
    // `resolve_db_path` takes no caller path: this used to accept a `dest`
    // that went straight into PathBuf, and `fs::copy` to an attacker-chosen
    // path overwrites whatever is there with the clinic's database. Nothing in
    // src/ ever passed one — the scheduler calls this bare, and BackupTab
    // exports through `save_file_bytes` with the native save dialog, which is
    // where a user-chosen destination belongs.
    let stamp = chrono_like_stamp();
    let target = path.with_extension(format!("sqlite.{stamp}.bak"));
    let tmp = path.with_extension(format!("sqlite.{stamp}.bak.tmp"));
    copy_file_durably(&path, &tmp, &target, "backup copy")?;
    Ok(target.to_string_lossy().to_string())
}

/// Keeps the current database file beside itself as `.premigration`.
///
/// The one-time encryption migration replaces the only copy of the clinic's
/// database, so the plaintext original must survive the swap. It is deleted
/// only on a later boot that opened the sealed file successfully
/// (`db_premigration_delete`), because until then it is the only recoverable
/// version. No caller-supplied path: the target is always the app's own file.
#[tauri::command]
fn db_premigration_save(state: State<DbState>) -> Result<Option<String>, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    if !path.is_file() {
        return Ok(None);
    }
    let target = path.with_extension("sqlite.premigration");
    let tmp = path.with_extension("sqlite.premigration.tmp");
    copy_file_durably(&path, &tmp, &target, "pre-migration copy")?;
    Ok(Some(target.to_string_lossy().to_string()))
}

/// Removes the `.premigration` copy. Only called after the sealed database
/// has opened, so the copy has proven it is no longer needed.
#[tauri::command]
fn db_premigration_delete(state: State<DbState>) -> Result<bool, String> {
    let path = {
        let path_lock = state.path.lock().unwrap();
        path_lock
            .as_ref()
            .ok_or_else(|| "database not loaded".to_string())?
            .clone()
    };
    let target = path.with_extension("sqlite.premigration");
    if !target.is_file() {
        return Ok(false);
    }
    fs::remove_file(&target).map_err(|e| format!("cannot remove the pre-migration copy: {e}"))?;
    Ok(true)
}

/// Formats calendar fields as the YYYYMMDD-HHMMSS stamp used in backup file
/// names and update receipts.
fn format_stamp(y: i64, mo: u32, d: u32, h: u32, m: u32, s: u32) -> String {
    format!("{y:04}{mo:02}{d:02}-{h:02}{m:02}{s:02}")
}

/// UTC civil date for a unix timestamp, for platforms with no local clock
/// available. Windows reads the OS local time instead.
#[cfg(any(not(windows), test))]
fn utc_stamp_from_secs(secs: u64) -> String {
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format_stamp(y, mo as u32, d as u32, h as u32, m as u32, s as u32)
}

/// Local-time filename stamp (YYYYMMDD-HHMMSS) without a chrono dep.
///
/// Windows asks the OS for local time (`GetLocalTime`), so the value shown in
/// update history and written into receipts matches the operator's clock.
/// Non-Windows builds have no std timezone API and use the UTC date.
fn chrono_like_stamp() -> String {
    #[cfg(windows)]
    {
        // SAFETY: GetLocalTime fills a SYSTEMTIME value; no pointers involved.
        let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
        format_stamp(
            t.wYear as i64,
            t.wMonth as u32,
            t.wDay as u32,
            t.wHour as u32,
            t.wMinute as u32,
            t.wSecond as u32,
        )
    }
    #[cfg(not(windows))]
    {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        utc_stamp_from_secs(secs)
    }
}

// ---- minimal base64 (std-only, avoids another dependency) ----
const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            b'=' => Ok(0), // padding — ignored via the chunk-length logic below
            _ => Err("invalid base64".into()),
        }
    }
    let clean: Vec<u8> = text.bytes().filter(|b| !b" \n\r\t".contains(b)).collect();
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        if chunk.len() != 4 {
            return Err("invalid base64 length".into());
        }
        let n = (val(chunk[0])? << 18)
            | (val(chunk[1])? << 12)
            | (val(chunk[2])? << 6)
            | val(chunk[3])?;
        out.push((n >> 16) as u8);
        if chunk[2] != b'=' {
            out.push((n >> 8) as u8);
        }
        if chunk[3] != b'=' {
            out.push(n as u8);
        }
    }
    Ok(out)
}

/// Opens a URL in the user's default system browser. Used by the in-app
/// update flow so the new installer downloads outside the sandboxed webview.
/// Only https URLs on known-good hosts are allowed — this is not a general
/// file/URL launcher.
#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    const ALLOWED_HOSTS: [&str; 3] = [
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ];
    // Parse once, properly — string-splitting the authority lets
    // "https://github.com:@evil.example/" through with host "github.com".
    let Ok(parsed) = reqwest::Url::parse(&url) else {
        return Err("URL is not parseable".into());
    };
    if parsed.scheme() != "https" {
        return Err("Only https URLs can be opened".into());
    }
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .ok_or_else(|| format!("URL host is not allowed: {url}"))?;
    if !ALLOWED_HOSTS.contains(&host.as_str()) {
        return Err(format!("URL host is not allowed: {host}"));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Shows a saved file in the OS file manager. Used by the print surfaces'
/// "Open folder" after Save PDF, so the operator does not have to remember the
/// path they picked in the save dialog.
///
/// Windows selects the file itself (`explorer /select,`); elsewhere the
/// containing folder is opened through the opener plugin. The path arrives
/// from the webview, so it is only acted on when it names an existing FILE -
/// this never launches an arbitrary path.
#[tauri::command]
fn reveal_saved_file(app: AppHandle, path: String) -> Result<(), String> {
    let target = std::path::PathBuf::from(&path);
    if !target.is_file() {
        return Err("That file no longer exists.".into());
    }
    /* Local paths only: explorer on a UNC path makes this machine authenticate
       to an attacker-controlled SMB share (NTLM coercion). A saved export is
       always an absolute path on a local drive. */
    if path.starts_with("\\\\") || path.starts_with("//") {
        return Err("Refusing to open a network path.".into());
    }
    if !target.is_absolute() {
        return Err("Refusing to open a relative path.".into());
    }

    #[cfg(target_os = "windows")]
    {
        let _ = &app;
        // explorer.exe returns a non-zero exit code even on success, so only
        // the spawn itself can be checked.
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", target.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let parent = target
            .parent()
            .ok_or("The file has no containing folder.")?
            .to_string_lossy()
            .into_owned();
        app.opener()
            .open_path(parent, None::<&str>)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Raw-githubhost names. Every entry here can be used to download — you'd
/// review any new host carefully.
const TRUSTED_UPDATE_HOSTS: [&str; 4] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    // gh-pages via the raw host is how `update-patch.json` and other metadata
    // live; the individual gh-pages branch cannot be fetched from here (Tauri
    // has no Pages URL knowledge), so the raw mirror is the canonical route.
    "raw.githubusercontent.com",
];

pub(crate) fn is_trusted_download_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else { return false };
    if url.scheme() != "https" {
        return false;
    }
    match url.host_str() {
        Some(h) => TRUSTED_UPDATE_HOSTS.contains(&h.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// Fetch raw text — shared with app_patch (hot patches).
pub(crate) async fn fetch_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let res = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }
    res.text().await.map_err(|e| format!("read failed: {e}"))
}

/// The expected checksum must be confirmed by the release's published
/// Parses the installer entry out of a release's SHA256SUMS.txt. Extracted so
/// the parser is unit-testable offline (audit #26). First line containing
/// `-setup.exe` whose hash field is 64 hex chars wins; anything else is
/// ignored. Returns None when no such line exists.
fn parse_sums_installer_hash(text: &str) -> Option<String> {
    for line in text.lines() {
        if !line.to_ascii_lowercase().contains("-setup.exe") {
            continue;
        }
        let hash = line.trim().split_whitespace().next().unwrap_or("");
        if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Version strings land in the staged filename, so the staging gate rejects
/// anything but digits, dots and the filename-legal prerelease characters
/// (hyphen/dot/alphanumerics), capped at 32 bytes. The 'v' prefix is NOT
/// accepted here — CI stamps the manifest with the bare tag, so a v here is
/// always an error, not a variant to accommodate.
fn is_valid_version_string(version: &str) -> bool {
    if version.len() > 32 {
        return false;
    }
    let (core, pre) = match version.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (version, None),
    };
    let mut part_count = 0usize;
    for part in core.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        part_count += 1;
    }
    if part_count == 0 {
        return false;
    }
    if let Some(p) = pre {
        if p.is_empty()
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
    }
    true
}

/// SHA256SUMS.txt: when the manifest provides one, both sources have to agree
/// exactly; the sums file is the authority either way. Any absence,
/// unparsable entry, or disagreement fails closed — no install, ever.
/// First 12 characters of a digest for the mismatch message. `chars`, not
/// bytes: the caller-controlled checksum is only length/prefix-checked, so
/// byte slicing can land inside a multibyte UTF-8 character and panic.
fn short_digest(digest: &str) -> String {
    digest.chars().take(12).collect()
}

async fn resolve_expected_checksum(
    client: &reqwest::Client,
    version: &str,
    provided: Option<&str>,
) -> Result<String, String> {
    if let Some(c) = provided {
        if !(c.len() == 7 + 64 && c.starts_with("sha256:")) {
            return Err("Provided update checksum is malformed — refusing to install.".into());
        }
    }
    /* Two trusted hosts, two short attempts each: a transient DNS/CDN hiccup
       on release download must not block an update when the gh-pages mirror
       (published by CI alongside update-manifest.json) is healthy, and vice
       versa. Still fails closed if neither source yields a valid sums file,
       and reports the underlying errors so the operator can tell a 404 from
       an offline machine or a blocked proxy. */
    let urls = [
        format!(
            "https://github.com/beingadil/Dental-Clinic-Management/releases/download/v{version}/SHA256SUMS.txt"
        ),
        format!(
            "https://raw.githubusercontent.com/beingadil/Dental-Clinic-Management/gh-pages/releases/v{version}/SHA256SUMS.txt"
        ),
    ];
    let mut errors = Vec::new();
    let mut text: Option<String> = None;
    for url in &urls {
        if !is_trusted_download_url(url) {
            continue;
        }
        for attempt in 1..=2 {
            match fetch_text(client, url).await {
                Ok(body) => {
                    text = Some(body);
                    break;
                }
                Err(e) => errors.push(format!("{url} (try {attempt}): {e}")),
            }
        }
        if text.is_some() {
            break;
        }
    }
    let text = text.ok_or_else(|| {
        format!(
            "Checksum file (SHA256SUMS.txt) is unavailable for v{version} — refusing to auto-install. {}",
            errors.join(" | ")
        )
    })?;
    let sums = parse_sums_installer_hash(&text).ok_or_else(|| {
        "Checksum file has no installer entry — refusing to auto-install.".to_string()
    })?;
    if let Some(c) = provided {
        let provided_hex = c[7..].to_ascii_lowercase();
        if provided_hex != sums {
            return Err(format!(
                "Manifest checksum ({}) and release checksum file ({}) disagree — update aborted.",
                short_digest(&provided_hex),
                short_digest(&sums)
            ));
        }
    }
    Ok(sums)
}

#[derive(Clone, Serialize)]
struct UpdateProgress {
    version: String,
    received: u64,
    total: u64,
    /// Coarse lifecycle step: `downloading` | `verifying` | `backup` | `ready`.
    /// The webview installer UI renders this as a step list, so the user can see
    /// what the updater is doing instead of an opaque spinner.
    stage: String,
}

/// Emits one `update://progress` event. Failures are non-fatal by design — the
/// event is cosmetic UI, the update itself must not fail because of it.
fn emit_progress(app: &AppHandle, version: &str, received: u64, total: u64, stage: &str) {
    let _ = app.emit(
        "update://progress",
        UpdateProgress {
            version: version.to_string(),
            received,
            total,
            stage: stage.to_string(),
        },
    );
}

/// Reads and validates the stage receipt written by `update_install`.
fn read_stage_receipt_in(dir: &std::path::Path) -> serde_json::Value {
    fs::read_to_string(dir.join("stage-receipt.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|r: &serde_json::Value| {
            r.get("magic").and_then(|m| m.as_str()) == Some(STAGE_RECEIPT_MAGIC)
        })
        .unwrap_or(serde_json::Value::Null)
}

fn read_stage_receipt() -> serde_json::Value {
    read_stage_receipt_in(&staging_dir())
}

/// SHA-256 of an already-staged installer file, hex-encoded.
fn hash_file(path: &std::path::Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

/// The one directory the updater owns on disk. Everything the updater writes
/// (staged installer, receipt, log) lives here, and nowhere else.
fn staging_dir() -> PathBuf {
    std::env::temp_dir().join("dental-solutions-update")
}

/// Serializes mutations of the staging directory between install, apply,
/// discard and boot cleanup.
///
/// Boot cleanup reads the stage receipt, decides, and deletes - while a stage
/// commit writes the receipt. Without one lock, cleanup can read the previous
/// (settled) receipt, the stage can write the new one, and cleanup can then
/// delete it: the verified installer is stranded as "interrupted" even though
/// nothing failed. The lock is only ever held for the short commit/cleanup
/// sections, never across a download.
static STAGING_LOCK: Mutex<()> = Mutex::new(());

fn staging_guard() -> std::sync::MutexGuard<'static, ()> {
    STAGING_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Removes the settled stage artifacts from `dir` unless its receipt names a
/// version other than the running build (a stage is downloaded or in flight).
///
/// Returns whether the directory was cleaned. Split from the command so the
/// pending/settled decision is unit-testable on a scratch directory.
fn cleanup_staging_dir(dir: &std::path::Path, running_version: &str) -> bool {
    let receipt = read_stage_receipt_in(dir);
    let receipt_version = receipt
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // A live receipt for a different version means a new update is staged or
    // in flight - touch nothing.
    if !receipt.is_null() && !receipt_version.is_empty() && receipt_version != running_version {
        return false;
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let removable = name == "stage-receipt.json"
                || name == "last-update.log"
                || (name.starts_with("Dental.Solutions_") && name.ends_with("_x64-setup.exe"));
            if removable {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    true
}

/// [`cleanup_staging_dir`] behind the staging lock.
///
/// Deferring (`false`, nothing touched) while a stage holds the lock is the
/// point: the in-flight stage owns the directory, and boot cleanup is
/// best-effort - the next boot cleans up.
fn cleanup_staging_dir_locked(
    dir: &std::path::Path,
    running_version: &str,
    lock: &Mutex<()>,
) -> bool {
    let _guard = match lock.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::WouldBlock) => return false,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
    };
    cleanup_staging_dir(dir, running_version)
}

/// Canonicalize `candidate` and require it to live inside the staging dir.
///
/// update_apply EXECUTES (and update_discard DELETES) a path that arrives via
/// a JSON file in %TEMP%. Without confinement, any process able to write that
/// file can name an arbitrary executable and the updater would run it. The
/// canonicalized prefix check closes the "different file, same receipt" path.
fn confined_staged_path(candidate: &str) -> Result<PathBuf, String> {
    let dir = staging_dir();
    let dir_canon = dir.canonicalize().unwrap_or_else(|_| dir.clone());
    let canonical = PathBuf::from(candidate)
        .canonicalize()
        .map_err(|e| format!("cannot resolve staged installer: {e}"))?;
    if !canonical.starts_with(&dir_canon) {
        return Err(
            "Staged installer is outside the update staging directory — refusing to use it."
                .into(),
        );
    }
    Ok(canonical)
}

/// Stages an update on the native side — it does NOT install and does NOT exit:
///
/// 1. streams the installer from a trusted GitHub release host to a temp file,
///    emitting `update://progress` events (the release-asset CDN sends no CORS
///    headers, so this must NOT run in the webview; it also keeps multi-MB
///    payloads out of it),
/// 2. verifies SHA-256 while streaming — fail closed, nothing is kept on a
///    missing or mismatched checksum,
/// 3. takes a safety backup of the live database,
/// 4. writes the stage receipt and returns the staged installer details.
///
/// Applying the update is a separate, explicit step (`update_apply`) so the app
/// only closes when the user asked for it — the updater must never decide to
/// quit a clinic's running application on its own.
#[tauri::command]
async fn update_install(
    app: AppHandle,
    state: State<'_, DbState>,
    version: String,
    download_url: Option<String>,
    expected_checksum: Option<String>,
) -> Result<serde_json::Value, String> {
    // The version lands in the staged filename — never allow path characters.
    if !is_valid_version_string(&version) {
        return Err("Refusing to install: invalid version string".into());
    }
    /* A downgrade is not an update: an OLD official installer verifies against
       its own release sums just as well as a new one. The webview chooses
       `version`, so the floor is enforced here, never in the UI alone. */
    let running_version = app.package_info().version.to_string();
    ensure_version_is_newer(&version, &running_version)?;

    // 600s covers the installer with enormous headroom: the bundle is ~4 MB, so
    // even a 100 kbps link finishes in well under a minute. This used to be
    // raised to an hour, which was only needed when the installer briefly
    // embedded the WebView2 runtime (~210 MB) and demanded 2.81 Mbps to
    // finish inside the budget. That variant was reverted to keep the
    // installer small; the timeout went back with it.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;

    let url = download_url
        .filter(|u| is_trusted_download_url(u))
        .ok_or_else(|| "Update source is not a trusted release host — refusing to download.".to_string())?;

    let expected = resolve_expected_checksum(&client, &version, expected_checksum.as_deref()).await?;

    // Stream to a temp file, hashing as we go.
    let dir = std::env::temp_dir().join("dental-solutions-update");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    /* A fresh subdirectory per install. The installer name is predictable, so
       a same-user process could pre-create it as a hardlink to a victim file
       and the write below would truncate that file through the link. A new
       directory plus CREATE_NEW (below) means the path cannot already exist. */
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let payload_dir = dir.join(format!("install-{stamp}"));
    fs::create_dir_all(&payload_dir).map_err(|e| e.to_string())?;
    let staged = payload_dir.join(format!("Dental.Solutions_{}_x64-setup.exe", version));

    let mut res = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Download failed: {e}"))?;
    /* reqwest follows redirects, and the allowlist above only saw the FIRST
       URL - a trusted host could redirect the download anywhere. Validate
       where we actually landed before a byte is trusted. */
    if !is_trusted_download_url(res.url().as_str()) {
        return Err(format!(
            "Update download redirected to an untrusted host ({}) - refusing.",
            res.url().host_str().unwrap_or("unknown")
        ));
    }
    if !res.status().is_success() {
        return Err(format!("Download failed (HTTP {}) for a trusted host", res.status()));
    }
    let total = res.content_length().unwrap_or(0);

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staged)
        .map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    emit_progress(&app, &version, received, total, "downloading");
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format!("Download interrupted: {e}"))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("cannot write staged update: {e}"))?;
        hasher.update(&chunk);
        received += chunk.len() as u64;
        // Throttle IPC traffic — the pill only needs a few updates per second.
        if last_emit.elapsed() >= std::time::Duration::from_millis(250) {
            last_emit = std::time::Instant::now();
            emit_progress(&app, &version, received, total, "downloading");
        }
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);

    emit_progress(&app, &version, received, total, "verifying");

    // Verify BEFORE keeping anything on disk.
    if received == 0 {
        let _ = fs::remove_file(&staged);
        return Err("Downloaded installer is empty — update aborted.".into());
    }
    let actual = hex::encode(hasher.finalize());
    if actual != expected {
        let _ = fs::remove_file(&staged);
        return Err(format!(
            "Checksum mismatch (expected {}, got {}) — update aborted, nothing was installed.",
            &expected[..12],
            &actual[..12]
        ));
    }

    /* #13 — when this build enforces Authenticode (a signed release channel),
       the installer must also verify. Placed before the database backup so a
       rejected file leaves nothing behind. When AUTHENTICODE_REQUIRED is
       false (today), the update chain is protected by SHA256SUMS.txt alone. */
    if AUTHENTICODE_REQUIRED {
        if let Err(e) = verify_authenticode(&staged) {
            let _ = fs::remove_file(&staged);
            return Err(e);
        }
    }

    // Refuse to auto-install over a database save that never reached disk.
    if state.path.lock().unwrap().is_none() {
        return Err("Database not loaded — refusing to update now; try again after the app has saved its data.".into());
    }

// Take a safety backup of the live database before the installer runs,
    // so a failed NSIS run can never take clinic data with it.
    emit_progress(&app, &version, received, total, "backup");
    let db_path = state.path.lock().unwrap().clone().unwrap();
    let backup = db_path.with_extension(format!(
        "sqlite.pre-update-{}-{}.bak",
        version,
        chrono_like_stamp()
    ));
    if let Err(e) = fs::copy(&db_path, &backup) {
        return Err(format!("Could not back up the database before updating: {e}"));
    }

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("cannot resolve app executable for relaunch: {e}"))?;
    let relaunch_target = installed_relaunch_target(&current_exe);

    // Machine-readable stage receipt — it is the boot-time source of truth for
    // "did the staged install land?" and the input `update_apply` reads to find
    // the staged installer. A silent write failure here is what produced the
    // false 'Install awaiting completion' banner (verified on this machine:
    // last-update.log exists, the receipt does not). Surface failures.
    let running_version = app.package_info().version.to_string();
    let receipt = build_stage_receipt(
        &version,
        &format!("sha256:{actual}"),
        received,
        &staged.display().to_string(),
        &relaunch_target.display().to_string(),
        &running_version,
    );
    let receipt_path = dir.join("stage-receipt.json");
    /* Commit under the staging lock. Boot cleanup reads this receipt and
       deletes by name; without the lock it could read the previous (settled)
       one, delete it after this write, and strand the verified installer as
       "interrupted" even though nothing failed (RB-18). */
    {
        let _staging = staging_guard();
        let _ = fs::write(
            dir.join("last-update.log"),
            format!(
                "{}: verified {} ({} bytes) — staged, waiting for restart approval\n",
                version,
                &actual[..12],
                received
            ),
        );
        if let Err(e) =
            fs::write(&receipt_path, serde_json::to_string_pretty(&receipt).unwrap_or_default())
        {
            // Returning here is the whole point: the UI must not offer "Restart &
            // Apply" for a staged update whose receipt does not exist — boot
            // would find no staged update and report failure, or worse, strand
            // the installer silently.
            return Err(format!(
                "Update staged but its receipt could not be written to {receipt_path:?}: {e}. Check that the temp directory is writable, then try again."
            ));
        }
    }

    emit_progress(&app, &version, received, total, "ready");
    Ok(receipt)
}

/// Relaunch the INSTALLED exe, not necessarily the one that is running: when
/// the updater is triggered from a dev build or a portable copy, `current_exe`
/// points outside the install dir and the freshly installed files would never
/// be launched. The NSIS uninstall registry (HKCU, per-user install) holds the
/// authoritative InstallLocation.
#[cfg(windows)]
fn installed_relaunch_target(current_exe: &std::path::Path) -> PathBuf {
    let reg = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Dental Solutions")
        .ok()
        .and_then(|k| k.get_value::<String, _>("InstallLocation").ok());
    let exe_name = current_exe
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "dental-solutions.exe".into());
    reg.map(|dir| PathBuf::from(dir).join(&exe_name))
        .filter(|p| p.exists())
        .unwrap_or_else(|| current_exe.to_path_buf())
}

#[cfg(not(windows))]
fn installed_relaunch_target(current_exe: &std::path::Path) -> PathBuf {
    current_exe.to_path_buf()
}

/// App directory of the running install — the dir whose `dist/` is served to
/// the webview. Source of truth is the NSIS InstallLocation (the authoritative
/// dir the uninstaller knows); fallback is the running exe's dir (portable and
/// dev builds).
pub(crate) fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let reg = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Dental Solutions")
            .ok()
            .and_then(|k| k.get_value::<String, _>("InstallLocation").ok())
            .map(PathBuf::from)
            .filter(|dir| dir.is_dir());
        if let Some(dir) = reg {
            return Ok(dir);
        }
    }
    let exe = std::env::current_exe()
        .map_err(|e| format!("cannot resolve app directory: {e}"))?;
    Ok(exe
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "cannot resolve app directory".to_string())?)
}

/// sha256 hex digest of `bytes` — used by hot-patch verification and tests.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Absolute path to Windows PowerShell, or `None` if it is not installed.
///
/// `Command::new("powershell")` looks the name up on the child's PATH. That
/// lookup is the whole reason the updater used to fail with "program not
/// found": a PATH that omits `%SystemRoot%\System32\WindowsPowerShell\v1.0`
/// (a trimmed service account, a sanitised launcher environment, a shell that
/// rewrote PATH) leaves nothing to resolve, and the update aborted with an
/// error that named the installer rather than the missing interpreter. The
/// installer's location is fixed by Windows, so resolve it directly.
#[cfg(windows)]
fn powershell_exe() -> Option<PathBuf> {
    let roots: Vec<PathBuf> = std::env::var("SystemRoot")
        .map(PathBuf::from)
        .into_iter()
        .chain(std::env::var("WINDIR").map(PathBuf::from))
        .chain([PathBuf::from(r"C:\Windows")])
        .collect();

    for root in roots {
        // The native view first, then the redirected one, so a 32-bit build
        // still finds PowerShell where WOW64 did not leave it.
        for base in [
            root.join("Sysnative").join("WindowsPowerShell").join("v1.0"),
            root.join("System32").join("WindowsPowerShell").join("v1.0"),
        ] {
            let candidate = base.join("powershell.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Escapes a path for embedding in a PowerShell single-quoted string literal.
/// A `'` in a path (legal on NTFS, and present in some user profile names)
/// would otherwise close the literal early and turn the waiter script into a
/// syntax error, reported to the operator as a failed install.
#[cfg(windows)]
fn ps_quote(path: &std::path::Path) -> String {
    path.display().to_string().replace('\'', "''")
}

/// Spawns a detached waiter that runs the silent NSIS installer AFTER this
/// process exits, then relaunches the app on the new version.
///
/// NSIS cannot replace the files of a running app, so the ordering matters:
/// the waiter waits for THIS process to exit, then runs the installer (no file
/// locks), waits for it to finish, and starts the app again.
/// CREATE_NEW_PROCESS_GROUP detaches the waiter from our console/job so it
/// outlives our exit; CREATE_NO_WINDOW keeps it invisible.
#[cfg(windows)]
fn spawn_install_waiter(staged: &std::path::Path, relaunch_target: &std::path::Path) -> Result<(), String> {
    let shell = powershell_exe().ok_or_else(|| {
        "Windows PowerShell was not found on this machine, so the update cannot be installed \
         automatically. Download the installer from the releases page and run it yourself."
            .to_string()
    })?;
    let script = format!(
        "Wait-Process -Id {} -ErrorAction SilentlyContinue; $p = Start-Process -FilePath '{}' -ArgumentList '/S /UPDATE' -PassThru -WindowStyle Hidden; Wait-Process -Id $p.Id; Start-Sleep -Milliseconds 800; Start-Process -FilePath '{}'",
        std::process::id(),
        ps_quote(staged),
        ps_quote(relaunch_target)
    );
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    Command::new(&shell)
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| {
            format!(
                "Could not start the update helper ({}) : {e}. You can install this update by \
                 downloading the installer from the releases page instead.",
                shell.display()
            )
        })
}

#[cfg(not(windows))]
fn spawn_install_waiter(
    _staged: &std::path::Path,
    _relaunch_target: &std::path::Path,
) -> Result<(), String> {
    Err("Silent auto-install is only implemented on Windows.".into())
}

/// Whether this build refuses installers that are not Authenticode-signed.
///
/// Deliberately a compile-time CONSTANT, not a runtime/env toggle: enforcement
/// must be flipped in the same deliberate release that first signs the builds
/// (paired with the CI "Sign the NSIS installer" step, which activates when the
/// WINDOWS_PFX_BASE64/WINDOWS_PFX_PASSWORD repository secrets exist). Enabling
/// this before a signed release would brick every client's auto-update — that
/// is why signing activates with secrets and enforcement activates with this
/// one-line flip, both in a release that says so in the changelog. While false,
/// updates stay protected by the SHA256SUMS.txt chain exactly as before.
const AUTHENTICODE_REQUIRED: bool = false;

/// Verifies the Authenticode signature of `path` via PowerShell's
/// Get-AuthenticodeSignature — the same check an administrator would run by
/// hand. Fail closed: any error or any non-'Valid' status aborts the install.
/// Only used when AUTHENTICODE_REQUIRED is compiled in.
#[cfg(windows)]
fn verify_authenticode(path: &std::path::Path) -> Result<(), String> {
    let shell = powershell_exe().ok_or_else(|| {
        "Windows PowerShell was not found on this machine, so the installer signature cannot be verified."
            .to_string()
    })?;
    let script = format!(
        "$s = Get-AuthenticodeSignature -FilePath '{}'; if ($s.Status -eq 'Valid') {{ exit 0 }} else {{ Write-Output $s.Status.ToString(); exit 1 }}",
        ps_quote(path)
    );
    let out = Command::new(&shell)
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .map_err(|e| format!("Could not run the signature check: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let status = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Err(format!(
        "Installer signature check failed{} — refusing to install an unsigned or tampered installer.",
        if status.is_empty() { String::new() } else { format!(" ({status})") }
    ))
}

#[cfg(not(windows))]
fn verify_authenticode(_path: &std::path::Path) -> Result<(), String> {
    Err("Signature verification is only implemented on Windows.".into())
}

/// Refuses a version that is not strictly newer than the running build.
///
/// A downgrade is not an update: an OLD official installer verifies against
/// its own release sums just as well as a new one. Both the staging and the
/// apply path enforce this in Rust, never in the UI alone.
fn ensure_version_is_newer(target: &str, running: &str) -> Result<(), String> {
    if let (Some(target_v), Some(running_v)) = (parse_semver(target), parse_semver(running)) {
        if semver_cmp(&target_v, &running_v) != std::cmp::Ordering::Greater {
            return Err(format!(
                "Refusing to install {target}: it is not newer than the running {running}."
            ));
        }
    }
    Ok(())
}

/// Whether `update_apply` may exit the app, given the outcome of the last
/// database save attempt in this process (`None` = nothing saved yet).
///
/// Exiting a clinic app with an in-memory database that could not be flushed
/// loses every case, payment and ledger entry written since the last good
/// save. A failed final flush must abort the update instead.
fn update_may_exit(last_save_ok: Option<bool>) -> Result<(), String> {
    if last_save_ok == Some(false) {
        return Err(
            "The database could not be saved, so the update was not applied. Fix the storage \
             problem (disk space, permissions, antivirus) and try again."
                .into(),
        );
    }
    Ok(())
}

/// Applies a staged update and closes the app — the ONLY path that exits.
///
/// Called exclusively from the user's "Restart & Apply Updates" action: the
/// updater must never decide by itself to close a clinic's running app. The
/// staged file is confined to the staging directory and re-verified against
/// the release's published SHA256SUMS.txt — NOT against the hash stored in
/// the receipt, which is self-referential (the receipt would be trusted to
/// vouch for itself). Any absence or disagreement fails closed — no install,
/// ever, including offline.
#[tauri::command]
async fn update_apply(app: AppHandle, state: State<'_, DbState>) -> Result<bool, String> {
    // Never exit with an in-memory database whose last flush failed.
    update_may_exit(*state.last_save_ok.lock().unwrap())?;
    let mut receipt = read_stage_receipt();

    // The version drives the SHA256SUMS.txt URL; validate it like the staging
    // path does before it goes anywhere near a request.
    let version = receipt
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|v| is_valid_version_string(v))
        .ok_or_else(|| {
            "The stage receipt carries an invalid version — check for updates again.".to_string()
        })?
        .to_string();

    // Same floor as update_install: a forged receipt must not downgrade the
    // app to an older (genuine, correctly checksummed) installer.
    ensure_version_is_newer(&version, &app.package_info().version.to_string())?;

    let staged_path = receipt
        .get("staged_path")
        .and_then(|p| p.as_str())
        .ok_or_else(|| "No staged update found — check for updates again.".to_string())?;
    let staged = confined_staged_path(staged_path)?;

    // The hash authority is the release's published SHA256SUMS.txt, fetched
    // over TLS from the trusted host — the same authority update_install
    // used. The receipt's checksum field is diagnostic only now.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let expected = resolve_expected_checksum(&client, &version, None)
        .await
        .map_err(|e| {
            format!(
                "Could not re-verify the staged installer against the release checksums: {e} \
                 If you are offline, reconnect and try again."
            )
        })?;

    let actual =
        hash_file(&staged).map_err(|e| format!("Could not re-verify the staged update: {e}"))?;
    if actual != expected {
        return Err(
            "The staged installer no longer matches the release checksum — update aborted, nothing was installed."
                .into(),
        );
    }
    // Re-derive the relaunch target instead of trusting the receipt: the
    // waiter launches this path after the installer runs, so a doctored
    // receipt must not be able to point it at an arbitrary executable.
    // installed_relaunch_target reads the NSIS registry entry with the
    // running exe as fallback — never a path from a JSON file.
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("cannot resolve app executable for relaunch: {e}"))?;
    let relaunch_target = installed_relaunch_target(&current_exe);

    // Launch the waiter BEFORE the marker: if the launch itself fails, the
    // receipt must not claim an apply was attempted when nothing was, or
    // every boot reports "update interrupted" forever. Spawning first makes
    // the failure honest and retryable from the UI.
    spawn_install_waiter(&staged, &relaunch_target)?;

    // Record that the installer was launched. If this process comes back on
    // the old version, diagnostics must report a failed apply instead of
    // offering the same installer again forever.
    let receipt_path = std::env::temp_dir()
        .join("dental-solutions-update")
        .join("stage-receipt.json");
    if let Some(obj) = receipt.as_object_mut() {
        obj.insert(
            "apply_requested_at".into(),
            serde_json::Value::String(chrono_like_stamp()),
        );
    }
    {
        // Same lock as boot cleanup: the receipt update and its deletion must
        // not interleave.
        let _staging = staging_guard();
        fs::write(
            &receipt_path,
            serde_json::to_string_pretty(&receipt).unwrap_or_default(),
        )
        .map_err(|e| format!("Installer was launched, but its receipt could not be updated: {e}"))?;
    }

    // Let the invoke response (Ok) reach the webview first, then exit. A hard
    // app.exit(0) raced the IPC reply on the download path and left the UI
    // stuck mid-update. 1.5 s covers a local reply + the debounced DB flush;
    // the waiter script tolerates any delay anyway (it waits for our PID).
    std::thread::sleep(std::time::Duration::from_millis(1500));
    app.exit(0);
    // Unreachable in practice — exit(0) tears down the runtime before the
    // response resolves.
    Ok(true)
}

/// Deletes a staged (downloaded, verified, not yet applied) update. Backs the
/// "Not now" action on the installer panel — declining an update must not leave
/// a multi-MB installer on disk or a receipt that nags on every boot.
#[tauri::command]
fn update_discard() -> Result<bool, String> {
    // Same lock as boot cleanup: discarding must not delete a receipt a
    // concurrent stage just wrote.
    let _staging = staging_guard();
    let dir = staging_dir();
    let receipt = read_stage_receipt();
    if let Some(staged) = receipt.get("staged_path").and_then(|p| p.as_str()) {
        // Only files inside the staging directory may be deleted.
        if let Ok(canon) = confined_staged_path(staged) {
            let _ = fs::remove_file(canon);
        }
    }
    let _ = fs::remove_file(dir.join("stage-receipt.json"));
    Ok(true)
}

/// Deletes the staged installer and receipt, and prunes stale `.pre-update-*`
/// database backups (keeps the newest one as the safety net). Called on boot
/// AFTER a settled receipt — the install landed, so nothing staged can still
/// be applied and those files only waste disk. Best-effort throughout: cleanup
/// must never block boot, and everything is confined to the staging dir and
/// the database directory.
///
/// Race safety: the caller fires this asynchronously, so a fresh automatic
/// check may have staged a NEWER update by the time this runs. The receipt
/// check and the deletes run under the staging lock (`STAGING_LOCK`), which
/// the stage commit takes too: if the receipt names a version other than the
/// running build - or a stage currently holds the lock - the staging dir is
/// left alone. Backups are still pruned down to the newest one, which is the
/// safety copy a pending stage just wrote.
#[tauri::command]
fn update_cleanup_settled(app: AppHandle, state: State<'_, DbState>) -> Result<bool, String> {
    let running_version = app.package_info().version.to_string();
    // The receipt check and the deletes run under the staging lock: a stage
    // commit cannot slip a fresh receipt in between them (RB-18). While a
    // stage holds the lock, cleanup defers.
    let cleaned = cleanup_staging_dir_locked(&staging_dir(), &running_version, &STAGING_LOCK);
    if let Some(db_path) = state.path.lock().unwrap().clone() {
        if let Some(db_dir) = db_path.parent() {
            let mut backups: Vec<PathBuf> = fs::read_dir(db_dir)
                .map(|rd| {
                    rd.flatten()
                        .map(|e| e.path())
                        .filter(|p| {
                            p.file_name()
                                .map(|n| {
                                    let n = n.to_string_lossy();
                                    n.contains(".pre-update-") && n.ends_with(".bak")
                                })
                                .unwrap_or(false)
                        })
                        .collect()
                })
                .unwrap_or_default();
            backups.sort_by_key(|p| {
                fs::metadata(p)
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
            });
            // Keep the newest backup; everything older is disposable.
            let stale = backups.len().saturating_sub(1);
            for p in backups.into_iter().take(stale) {
                let _ = fs::remove_file(p);
            }
        }
    }
    Ok(cleaned)
}

/// Magic string marking a genuine stage receipt (updateInstaller.ts filters
/// on the same value).
const STAGE_RECEIPT_MAGIC: &str = "DENTALUPDATE-RECEIPT";

/// Build the machine-readable stage receipt written after a verified update
/// download. The frontend reads it on next boot to record "Updated to vX"
/// even when app.exit(0) races the IPC reply. Extracted for unit tests —
/// this payload is the update chain's source of truth.
fn build_stage_receipt(
    version: &str,
    checksum: &str,
    bytes: u64,
    staged_path: &str,
    relaunch_target: &str,
    previous_version: &str,
) -> serde_json::Value {
    serde_json::json!({
        "magic": STAGE_RECEIPT_MAGIC,
        "version": version,
        "checksum": checksum,
        "bytes": bytes,
        "staged_at": chrono_like_stamp(),
        "staged_path": staged_path,
        "relaunch_target": relaunch_target,
        "previous_version": previous_version,
    })
}

/// One identifier inside a prerelease tag: all-numeric identifiers compare
/// numerically (and sort below alphanumerics); others compare in ASCII order.
#[derive(PartialEq, Eq, Clone, Debug)]
enum SemverId {
    Num(u64),
    Alpha(String),
}

#[derive(PartialEq, Eq, Clone, Debug)]
struct ParsedVersion {
    /// Dotted numeric core; compared component-wise, zero-padded — any length.
    core: Vec<u64>,
    pre: Vec<SemverId>,
}

/// Parses `v?X(.Y(.Z)…)?(-pre.…)?`. Mirror of `parseVersion` in
/// src/services/updateService.ts — keep both in step; the golden fixtures in
/// tests/services/updateService.test.ts and the Rust tests below pin the same
/// cases. Returns None on anything else.
fn parse_semver(raw: &str) -> Option<ParsedVersion> {
    let trimmed = raw.trim();
    let s = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let (core_s, pre_s) = match s.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (s, None),
    };
    let mut core = Vec::new();
    for part in core_s.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        core.push(part.parse().ok()?);
    }
    if core.is_empty() {
        return None;
    }
    let mut pre = Vec::new();
    if let Some(p) = pre_s {
        for id in p.split('.') {
            if id.is_empty() {
                return None;
            }
            if id.bytes().all(|b| b.is_ascii_digit()) {
                pre.push(SemverId::Num(id.parse().ok()?));
            } else {
                pre.push(SemverId::Alpha(id.to_string()));
            }
        }
    }
    Some(ParsedVersion { core, pre })
}

/// Full-semver comparison. Rules (mirror of `compareVersions` in
/// updateService.ts):
/// - the numeric core is compared component-wise and zero-padded, so a
///   four-part `2.31.26.1` outranks `2.31.26` instead of truncating to it;
/// - a prerelease sorts BEFORE its release (`2.31.27-rc.1 < 2.31.27`);
/// - prerelease identifiers compare numerically when all-numeric, otherwise in
///   ASCII order; an all-numeric identifier sorts below an alphanumeric one;
///   a shorter identifier list sorts below a longer one that extends it.
fn semver_cmp(a: &ParsedVersion, b: &ParsedVersion) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let len = a.core.len().max(b.core.len());
    for i in 0..len {
        let ord = a
            .core
            .get(i)
            .copied()
            .unwrap_or(0)
            .cmp(&b.core.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, true) => return Ordering::Equal,
        // A release outranks any of its own prereleases.
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    for i in 0..a.pre.len().max(b.pre.len()) {
        let (Some(x), Some(y)) = (a.pre.get(i), b.pre.get(i)) else {
            return a.pre.len().cmp(&b.pre.len());
        };
        let ord = match (x, y) {
            (SemverId::Num(x), SemverId::Num(y)) => x.cmp(y),
            (SemverId::Num(_), SemverId::Alpha(_)) => Ordering::Less,
            (SemverId::Alpha(_), SemverId::Num(_)) => Ordering::Greater,
            (SemverId::Alpha(x), SemverId::Alpha(y)) => x.cmp(y),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

/// Classifies a stage receipt against the build that is actually running.
///
/// A receipt whose version matches the running build has settled. A receipt
/// for an older build is obsolete and must never be offered as a downgrade.
/// A receipt with an `apply_requested_at` marker but a newer version means the
/// installer was launched and did not land — treating that as `pending`
/// re-offered the same installer on every boot, which is the update loop.
fn receipt_status(receipt: &serde_json::Value, running_version: &str) -> &'static str {
    if receipt.is_null() {
        return "none";
    }
    let receipt_version = receipt.get("version").and_then(|v| v.as_str()).unwrap_or_default();
    if receipt_version == running_version {
        return "settled";
    }
    if matches!(
        (parse_semver(receipt_version), parse_semver(running_version)),
        (Some(receipt), Some(running)) if semver_cmp(&running, &receipt) == std::cmp::Ordering::Greater
    ) {
        return "obsolete";
    }
    if receipt
        .get("apply_requested_at")
        .and_then(|v| v.as_str())
        .is_some()
    {
        "failed"
    } else {
        "pending"
    }
}

/// Boot-time update diagnostics for Settings → Updates.
///
/// Returns the receipt of the last staged install (if any) plus the exe's
/// embedded version. A half-applied install shows up as a receipt whose
/// version differs from the running exe, or an exe that predates the last
/// staged receipt.
#[tauri::command]
fn update_diagnostics(app: AppHandle) -> Result<serde_json::Value, String> {
    let receipt: serde_json::Value = read_stage_receipt();

    // The app version stamped into the installer and tauri.conf.json, NOT
    // Cargo's package version: those two drifted to 2.31.18/2.31.20 and every
    // installed 2.31.20 build looked like an unfinished install of itself.
    let running_version = app.package_info().version.to_string();

    let status = receipt_status(&receipt, &running_version);

    // A 'pending' receipt is only actionable while the staged installer file
    // still exists — the waiter runs THAT exe on our exit. If it is gone
    // (partial install already consumed it, or the temp dir was cleaned),
    // no amount of app-closing completes anything, so the UI must not ask
    // the user to close the app.
    let staged_installer_present = receipt
        .get("staged_path")
        .and_then(|p| p.as_str())
        .map(|p| fs::metadata(p).map(|m| m.is_file()).unwrap_or(false))
        .unwrap_or(false);

    Ok(serde_json::json!({
        "running_version": running_version,
        "receipt": receipt,
        "receipt_status": status,
        "staged_installer_present": staged_installer_present,
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(DbState {
            path: Mutex::new(None),
            last_save_ok: Mutex::new(None),
        })
        .manage(native_db::NativeDbState::default())
        .invoke_handler(tauri::generate_handler![
            native_db::native_db_open,
            native_db::native_db_apply,
            native_db::native_db_query_page,
            native_db::native_db_stats,
            native_db::native_db_maintenance,
            native_db::native_db_backup,
            native_db::native_db_verify_file,
            native_db::native_db_close,
            db_load,
            db_read_bytes,
            db_read_bytes_range,
            db_save_bytes,
            auth_index_load,
            auth_index_save,
            db_backup_file,
            db_premigration_save,
            db_premigration_delete,
            recovery_backup_find,
            backup_list,
            backup_delete,
            backup_purge_all,
            open_external,
            update_install,
            update_apply,
            update_discard,
            update_cleanup_settled,
            update_diagnostics,
            /* NOT registered: apply_app_patch is an unsigned remote-code
               channel (the manifest authenticates nothing - its hashes live in
               the same file). The hot-patch channel is disabled in production
               (HOT_PATCH_ENABLED in updateService), and a JS-only gate is not a
               boundary: an injected script could invoke the command directly.
               Re-register only with a signed manifest. */
            jarvis_ai::jarvis_ai_set_key,
            jarvis_ai::jarvis_ai_clear_key,
            jarvis_ai::jarvis_ai_keys_present,
            jarvis_ai::jarvis_ai_list_models,
            jarvis_ai::jarvis_chat,
            jarvis_ai::jarvis_probe,
            jarvis_ai::jarvis_transcribe,
            jarvis_ai::jarvis_ui_action_nonce,
            gdrive_backup::gdrive_connect_start,
            gdrive_backup::gdrive_connect_poll,
            gdrive_backup::gdrive_status,
            gdrive_backup::gdrive_disconnect,
            gdrive_backup::gdrive_ensure_folder,
            gdrive_backup::gdrive_upload,
            gdrive_backup::gdrive_list,
            gdrive_backup::gdrive_download,
            gdrive_backup::gdrive_delete,
            pdf_save::save_webview_as_pdf,
            pdf_save::print_webview_as_pdf,
            reveal_saved_file,
            file_export::save_file_bytes
        ])
        // MUST stay above every other plugin: the single-instance hook has to
        // decide "am I the first process?" before any other plugin initialises
        // against a database file the second process would then overwrite.
        //
        // Desktop persistence is whole-file read-modify-write (db_read_bytes →
        // mutate in sql.js → db_save_bytes rewrites the entire file), so a
        // second instance is not a harmless duplicate window: it loads the same
        // file, diverges in memory, and its next save is last-writer-wins. A
        // double-click on the shortcut could silently drop a case, an invoice
        // or a payment. The second launch therefore focuses the first window
        // and exits; argv/cwd are ignored because nothing in this app passes a
        // file to the second process.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                // A window that is minimized or hidden to the tray reads as
                // "the app did not start" — the operator clicks again and we
                // are back to two engines. Errors are ignored deliberately:
                // a window that is already focused can refuse set_focus on
                // some window managers, and that must not panic the callback.
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        /* `open_external` and the print hand-off call `app.opener()`, which
           resolves the plugin's managed state. Without this registration the
           call panics after the PDF is rendered and the JS promise never
           settles, so Print hangs instead of falling back. */
        .plugin(tauri_plugin_opener::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A REAL SQLite file whose one row names it, so a test can tell which
    /// copy survived recovery.
    fn write_sqlite(path: &std::path::Path, marker: &str) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE marker(x TEXT); INSERT INTO marker VALUES ('{marker}');"
        ))
        .unwrap();
    }

    fn marker_of(path: &std::path::Path) -> String {
        let conn =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row("SELECT x FROM marker", [], |r| r.get(0)).unwrap()
    }

    /// A plausible sealed-at-rest envelope: magic plus enough framing to be a
    /// real payload. Rust cannot decrypt it - the webview's AEAD check is the
    /// authority on its contents.
    fn sealed_envelope() -> Vec<u8> {
        let mut sealed = b"DENTALDB1".to_vec();
        sealed.extend_from_slice(&[7u8; 64]);
        sealed
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A crash between fsync and rename leaves the only complete database
    /// under the .tmp name. Boot must promote it, never create an empty
    /// database over it.
    #[test]
    fn recovers_a_complete_temp_save_when_the_main_file_is_gone() {
        let dir = scratch_dir("dental-recover");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        write_sqlite(&tmp, "from the crashed save");

        assert!(recover_interrupted_save(&main).unwrap());
        assert_eq!(marker_of(&main), "from the crashed save");
        assert!(!tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// The ordinary crash: the tmp was fsynced but never renamed. It is
    /// NEWER than the main file and holds the newest clinic data.
    #[test]
    fn promotes_a_newer_temp_over_an_older_main() {
        let dir = scratch_dir("dental-recover-newer");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        write_sqlite(&main, "old");
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_sqlite(&tmp, "new");

        assert!(recover_interrupted_save(&main).unwrap());
        assert_eq!(marker_of(&main), "new");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A stale tmp (older than the live database) is left alone - and never
    /// deleted, since nothing here can be sure it is worthless.
    #[test]
    fn keeps_a_newer_main_and_leaves_the_stale_temp() {
        let dir = scratch_dir("dental-recover-keep");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        write_sqlite(&tmp, "stale");
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_sqlite(&main, "live");

        assert!(!recover_interrupted_save(&main).unwrap());
        assert_eq!(marker_of(&main), "live");
        assert!(tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A crash mid-write leaves the SQLite header but not the whole file:
    /// the page arithmetic and quick_check must reject it.
    #[test]
    fn never_promotes_a_half_written_temp() {
        let dir = scratch_dir("dental-recover-bad");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        fs::write(&tmp, b"SQLite format 3\0 but only half of the pages").unwrap();

        assert!(!recover_interrupted_save(&main).unwrap());
        assert!(!main.exists());
        assert!(tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// The sealed save that crashed between fsync and rename: the newest
    /// clinic data is the DENTALDB1 temp. Rust cannot decrypt it, but a
    /// plausible envelope is enough to promote - the webview authenticates
    /// it on load - otherwise the newest save is stranded forever.
    #[test]
    fn promotes_a_newer_sealed_temp_over_an_older_main() {
        let dir = scratch_dir("dental-recover-sealed-newer");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        write_sqlite(&main, "old");
        std::thread::sleep(std::time::Duration::from_millis(30));
        let sealed = sealed_envelope();
        fs::write(&tmp, &sealed).unwrap();

        assert!(recover_interrupted_save(&main).unwrap());
        assert_eq!(fs::read(&main).unwrap(), sealed);
        assert!(!tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// An OLDER sealed temp is a leftover, not the newest save: it must not
    /// replace a newer main file - and is never deleted on a guess.
    #[test]
    fn keeps_an_older_sealed_temp() {
        let dir = scratch_dir("dental-recover-sealed-old");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        fs::write(&tmp, sealed_envelope()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_sqlite(&main, "live");

        assert!(!recover_interrupted_save(&main).unwrap());
        assert_eq!(marker_of(&main), "live");
        assert!(tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Sealed promotion must not weaken the plaintext rule: a truncated real
    /// SQLite temp still fails the header page arithmetic and quick_check.
    #[test]
    fn refuses_a_truncated_plaintext_temp() {
        let dir = scratch_dir("dental-recover-truncated");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        let src = dir.join("src.sqlite");
        write_sqlite(&src, "new");
        let bytes = fs::read(&src).unwrap();
        fs::write(&tmp, &bytes[..bytes.len() / 2]).unwrap();

        assert!(!recover_interrupted_save(&main).unwrap());
        assert!(!main.exists());
        assert!(tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A sealed envelope too short to hold magic + IV + tag is not the newest
    /// save, just a broken file: leave it and the main database alone.
    #[test]
    fn never_promotes_a_truncated_sealed_temp() {
        let dir = scratch_dir("dental-recover-sealed-short");
        let main = dir.join("dental_solutions.sqlite");
        let tmp = main.with_extension("sqlite.tmp");
        write_sqlite(&main, "old");
        std::thread::sleep(std::time::Duration::from_millis(30));
        fs::write(&tmp, b"DENTALDB1").unwrap();

        assert!(!recover_interrupted_save(&main).unwrap());
        assert_eq!(marker_of(&main), "old");
        assert!(tmp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Boot must classify the file before SQLite touches it: a real database
    /// and a sealed envelope are accepted, while empty or garbage bytes are
    /// refused instead of being opened as a database.
    #[test]
    fn db_load_validation_accepts_sqlite_and_sealed_and_rejects_empty_or_garbage() {
        let dir = scratch_dir("dental-load-validate");
        let main = dir.join("dental_solutions.sqlite");

        // Missing file: a fresh install, created by the load path.
        assert_eq!(db_file_payload_kind(&main).unwrap(), None);

        // A real SQLite database is plaintext.
        write_sqlite(&main, "real");
        assert_eq!(
            db_file_payload_kind(&main).unwrap(),
            Some(DbPayloadKind::Sqlite)
        );

        // The sealed at-rest envelope is accepted - the webview decrypts it.
        fs::write(&main, sealed_envelope()).unwrap();
        assert_eq!(
            db_file_payload_kind(&main).unwrap(),
            Some(DbPayloadKind::Sealed)
        );

        // Empty: nothing SQLite could ever open.
        fs::write(&main, b"").unwrap();
        assert!(db_file_payload_kind(&main).is_err());

        // Garbage is refused, not handed to SQLite.
        fs::write(&main, b"definitely not a database").unwrap();
        assert!(db_file_payload_kind(&main).is_err());

        // A sealed envelope shorter than magic + IV + tag is not plausible.
        fs::write(&main, b"DENTALDB1").unwrap();
        assert!(db_file_payload_kind(&main).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    /// Boot's own decision, not just the classifier: a missing or plaintext
    /// file opens, a sealed envelope skips SQLite, an empty leftover stays
    /// "no snapshot", and junk is refused with guidance the operator can act
    /// on (restore a backup) instead of a bare parse error.
    #[test]
    fn db_load_plan_keeps_empty_and_refuses_garbage_with_restore_guidance() {
        let dir = scratch_dir("dental-load-plan");
        let main = dir.join("dental_solutions.sqlite");

        // Missing file: a fresh install - SQLite creates it on open.
        assert_eq!(db_load_plan(&main).unwrap(), DbLoadPlan::Open);

        // Empty: a leftover with nothing to protect; the webview reads it as
        // "no snapshot" and starts fresh.
        fs::write(&main, b"").unwrap();
        assert_eq!(db_load_plan(&main).unwrap(), DbLoadPlan::NoSnapshot);

        // A real SQLite database is handed to SQLite.
        write_sqlite(&main, "real");
        assert_eq!(db_load_plan(&main).unwrap(), DbLoadPlan::Open);

        // The sealed at-rest envelope is never opened by SQLite.
        fs::write(&main, sealed_envelope()).unwrap();
        assert_eq!(db_load_plan(&main).unwrap(), DbLoadPlan::Sealed);

        // Garbage is refused with restore guidance, not opened.
        fs::write(&main, b"definitely not a database").unwrap();
        let err = db_load_plan(&main).unwrap_err();
        let guidance = err.to_ascii_lowercase();
        assert!(
            guidance.contains("restore") && guidance.contains("backup"),
            "refusal has no restore guidance: {err}"
        );

        // A truncated SQLite header (magic, no page) is refused too.
        fs::write(&main, b"SQLite format 3\0").unwrap();
        assert!(db_load_plan(&main).is_err());

        // A sealed envelope shorter than magic + IV + tag is not plausible.
        fs::write(&main, b"DENTALDB1").unwrap();
        assert!(db_load_plan(&main).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    // --- db save path: never trade the only database copy for a bad write ---

    #[test]
    fn refuses_to_save_an_empty_payload() {
        let dir = scratch_dir("dental-save-empty");
        let main = dir.join("dental_solutions.sqlite");
        write_sqlite(&main, "live");

        assert!(save_db_bytes_to(&main, b"").is_err());
        assert_eq!(marker_of(&main), "live");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_to_save_bytes_that_cannot_be_a_database() {
        let dir = scratch_dir("dental-save-garbage");
        let main = dir.join("dental_solutions.sqlite");
        write_sqlite(&main, "live");

        assert!(save_db_bytes_to(&main, b"SQLite format 3\0 truncated").is_err());
        assert!(save_db_bytes_to(&main, b"definitely not a database").is_err());
        assert_eq!(marker_of(&main), "live");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saves_a_complete_database_and_leaves_no_prev_on_success() {
        let dir = scratch_dir("dental-save-ok");
        let main = dir.join("dental_solutions.sqlite");
        let src = dir.join("src.sqlite");
        write_sqlite(&main, "old");
        write_sqlite(&src, "new");
        let bytes = fs::read(&src).unwrap();

        save_db_bytes_to(&main, &bytes).unwrap();
        assert_eq!(marker_of(&main), "new");
        assert!(!main.with_extension("sqlite.prev").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn accepts_a_sealed_at_rest_envelope() {
        let dir = scratch_dir("dental-save-sealed");
        let main = dir.join("dental_solutions.sqlite");
        let mut sealed = b"DENTALDB1".to_vec();
        sealed.extend_from_slice(&[7u8; 64]);

        save_db_bytes_to(&main, &sealed).unwrap();
        assert_eq!(fs::read(&main).unwrap(), sealed);
        let _ = fs::remove_dir_all(&dir);
    }

    /// The saved bytes are the clinic's whole database: the directory that
    /// holds it must not keep the permissive ACL it inherited.
    #[cfg(windows)]
    #[test]
    fn saving_the_database_restricts_the_directory_acl() {
        let dir = scratch_dir("dental-save-acl");
        let main = dir.join("dental_solutions.sqlite");

        save_db_bytes_to(&main, &sealed_envelope()).unwrap();

        let out = std::process::Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls runs on Windows");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!text.contains("(I)"), "inherited entries remain:\n{text}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn saving_the_database_keeps_it_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("dental-save-unix");
        let main = dir.join("dental_solutions.sqlite");

        save_db_bytes_to(&main, &sealed_envelope()).unwrap();

        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&main).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// The stage receipt is the update chain's boot-time source of truth
    /// ("did the staged install land?"). The missing-receipt incident
    /// (2026-09-30) produced a false "close the app to install" banner, so
    /// pin the payload shape the frontend's updateInstaller.ts filters on.
    #[test]
    fn stage_receipt_has_magic_and_full_payload() {
        let r = build_stage_receipt(
            "2.12.4",
            "sha256:abc123",
            3_857_934,
            "C:/temp/dental-solutions-update/setup.exe",
            "C:/Program Files/Dental Solutions/dental-solutions.exe",
            "2.12.3",
        );
        assert_eq!(r["magic"], STAGE_RECEIPT_MAGIC);
        assert_eq!(r["version"], "2.12.4");
        assert_eq!(r["checksum"], "sha256:abc123");
        assert_eq!(r["bytes"], 3_857_934);
        assert_eq!(r["staged_path"], "C:/temp/dental-solutions-update/setup.exe");
        assert_eq!(r["relaunch_target"], "C:/Program Files/Dental Solutions/dental-solutions.exe");
        assert_eq!(r["previous_version"], "2.12.3");
        // staged_at must be present and non-empty (the frontend shows it).
        assert!(!r["staged_at"].as_str().unwrap_or_default().is_empty());
    }

    /// The diagnostics filter accepts exactly the magic we emit — a stale or
    /// hand-edited receipt file must never read as a staged install.
    #[test]
    fn diagnostics_magic_filter_matches_emitted_receipt() {
        let r = build_stage_receipt("2.13.0", "sha256:x", 1, "p", "t", "2.12.3");
        let text = serde_json::to_string_pretty(&r).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            parsed.get("magic").and_then(|m| m.as_str()),
            Some(STAGE_RECEIPT_MAGIC)
        );
    }

    /// A receipt whose install landed must settle against the running build.
    #[test]
    fn receipt_for_running_version_is_settled() {
        let r = build_stage_receipt("2.31.21", "sha256:x", 1, "p", "t", "2.31.20");
        assert_eq!(receipt_status(&r, "2.31.21"), "settled");
    }

    /// An installer that was launched but left the old build running must not
    /// be offered again as "ready" on every boot.
    #[test]
    fn applied_but_unlanded_receipt_is_failed_not_pending() {
        let mut r = build_stage_receipt("2.31.21", "sha256:x", 1, "p", "t", "2.31.20");
        assert_eq!(receipt_status(&r, "2.31.20"), "pending");
        r["apply_requested_at"] = serde_json::json!("20261106-120000");
        assert_eq!(receipt_status(&r, "2.31.20"), "failed");
        assert_eq!(receipt_status(&r, "2.31.21"), "settled");
    }

    /// A receipt left over from an older build must not be offered as a
    /// downgrade once a newer build is installed.
    #[test]
    fn older_receipt_is_obsolete() {
        let r = build_stage_receipt("2.31.18", "sha256:x", 1, "p", "t", "2.31.10");
        assert_eq!(receipt_status(&r, "2.31.21"), "obsolete");
    }

    #[test]
    fn absent_receipt_is_none() {
        assert_eq!(receipt_status(&serde_json::Value::Null, "2.31.20"), "none");
    }

    // --- Version parser (mirrors the golden fixtures in tests/services/updateService.test.ts) ---
    #[test]
    fn parse_semver_handles_two_three_four_components_and_prerelease() {
        let v = parse_semver("2.31.26").unwrap();
        assert_eq!(v.core, vec![2, 31, 26]);
        assert!(v.pre.is_empty());

        let v4 = parse_semver("2.31.26.1").unwrap();
        assert_eq!(v4.core, vec![2, 31, 26, 1]);

        let pre = parse_semver("2.31.27-rc.1").unwrap();
        assert_eq!(pre.pre, vec![SemverId::Alpha("rc".to_string()), SemverId::Num(1)]);

        let vprefixed = parse_semver("v2.31.27").unwrap();
        assert_eq!(vprefixed.core, vec![2, 31, 27]);

        assert!(parse_semver("not a version").is_none());
        assert!(parse_semver("2.31.").is_none());
        assert!(parse_semver("2..31").is_none());
    }

    #[test]
    fn four_part_version_outranks_three() {
        // The old parser truncated “2.31.26.1” to 2.31.26 — it must NOT compare equal.
        let a = parse_semver("2.31.26.1").unwrap();
        let b = parse_semver("2.31.26").unwrap();
        assert_eq!(semver_cmp(&a, &b), std::cmp::Ordering::Greater);
        assert_eq!(semver_cmp(&b, &a), std::cmp::Ordering::Less);
    }

    #[test]
    fn prerelease_sorts_before_release() {
        let rc = parse_semver("2.31.27-rc.1").unwrap();
        let rel = parse_semver("2.31.27").unwrap();
        assert_eq!(semver_cmp(&rc, &rel), std::cmp::Ordering::Less);
        assert_eq!(semver_cmp(&rel, &rc), std::cmp::Ordering::Greater);
    }

    #[test]
    fn prerelease_numeric_identifiers_compare_numerically() {
        let a = parse_semver("2.31.27-rc.2").unwrap();
        let b = parse_semver("2.31.27-rc.10").unwrap();
        assert_eq!(semver_cmp(&a, &b), std::cmp::Ordering::Less);
        // Numeric < alphanumeric; shorter list < longer extension.
        let num = parse_semver("2.31.27-1").unwrap();
        let alpha = parse_semver("2.31.27-a").unwrap();
        assert_eq!(semver_cmp(&num, &alpha), std::cmp::Ordering::Less);
        let short = parse_semver("2.31.27-rc").unwrap();
        let long = parse_semver("2.31.27-rc.1").unwrap();
        assert_eq!(semver_cmp(&short, &long), std::cmp::Ordering::Less);
    }

    #[test]
    fn staging_version_gate_rejects_garbage_and_allows_prerelease() {
        assert!(is_valid_version_string("2.31.29"));
        assert!(is_valid_version_string("2.31.29-rc.1"));
        assert!(!is_valid_version_string(""));
        assert!(!is_valid_version_string("v2.31.29"));   // CI stamps the bare tag
        assert!(!is_valid_version_string("2.31.x"));
        assert!(!is_valid_version_string("../../etc"));
        assert!(!is_valid_version_string("2.31.29; rm -rf /"));
        assert!(!is_valid_version_string(&"1".repeat(33)));
    }

    // --- Local-time stamp ---
    #[test]
    fn stamp_zero_pads_every_field() {
        assert_eq!(format_stamp(2026, 1, 2, 3, 4, 5), "20260102-030405");
        assert_eq!(format_stamp(999, 12, 31, 23, 59, 59), "09991231-235959");
    }

    #[test]
    fn utc_stamp_matches_known_instants() {
        assert_eq!(utc_stamp_from_secs(0), "19700101-000000");
        // 2000-02-29T00:00:00Z: the leap-day branch of the civil-date math.
        assert_eq!(utc_stamp_from_secs(951_782_400), "20000229-000000");
        assert_eq!(utc_stamp_from_secs(1_700_000_000), "20231114-221320");
    }

    /// The stamp must follow the operator's wall clock, not UTC: in Pakistan
    /// (UTC+5) the old implementation showed "staged at" five hours early.
    /// Compare to the minute, accepting the before/after reading because the
    /// clock can tick over between the two calls.
    #[cfg(windows)]
    #[test]
    fn stamp_follows_the_local_clock() {
        use windows::Win32::System::SystemInformation::GetLocalTime;
        let head = |t: windows::Win32::Foundation::SYSTEMTIME| {
            format!(
                "{:04}{:02}{:02}-{:02}{:02}",
                t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute
            )
        };
        let before = unsafe { GetLocalTime() };
        let stamp = chrono_like_stamp();
        let after = unsafe { GetLocalTime() };
        let got = &stamp[..13];
        assert!(
            got == head(before) || got == head(after),
            "stamp {stamp} does not match the local clock"
        );
    }

    // --- SHA256SUMS.txt parser (audit #26) ---
    #[test]
    fn sums_parser_picks_the_setup_exe_entry() {
        let text = "5a415e5ea264c7299d9129b3956114182d4cc0a3bff2a60e29b70c342f89e8f8  Dental.Solutions_2.31.28_x64-setup.exe\n";
        assert_eq!(
            parse_sums_installer_hash(text).as_deref(),
            Some("5a415e5ea264c7299d9129b3956114182d4cc0a3bff2a60e29b70c342f89e8f8")
        );
        // Upper-case digests are normalised to lower case.
        let upper = "5A415E5EA264C7299D9129B3956114182D4CC0A3BFF2A60E29B70C342F89E8F8  Dental.Solutions_2.31.28_x64-setup.exe\r\n";
        assert_eq!(
            parse_sums_installer_hash(upper).as_deref(),
            Some("5a415e5ea264c7299d9129b3956114182d4cc0a3bff2a60e29b70c342f89e8f8")
        );
    }

    #[test]
    fn sums_parser_ignores_unrelated_lines_and_short_hashes() {
        let text = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcded  checksum-sha256.txt\nabc123  Dental.Solutions_2.31.28_x64-setup.exe\nDEADC0DE  setup.exe\n";
        assert!(parse_sums_installer_hash(text).is_none());

        // A valid 64-hex upper-case digest is accepted and normalised.
        let real = format!("{}{}", "DEADC0DE", "0".repeat(56)); // exactly 64 hex chars
        let line = format!("{real}  Dental.Solutions_2.31.28_x64-setup.exe\n");
        assert_eq!(parse_sums_installer_hash(&line).as_deref(), Some(real.to_ascii_lowercase().as_str()));
    }

    #[test]
    fn both_checksum_sources_are_trusted_hosts() {
        for url in [
            "https://github.com/beingadil/Dental-Clinic-Management/releases/download/v2.48.30/SHA256SUMS.txt",
            "https://raw.githubusercontent.com/beingadil/Dental-Clinic-Management/gh-pages/releases/v2.48.30/SHA256SUMS.txt",
        ] {
            assert!(is_trusted_download_url(url), "checksum source must be trusted: {url}");
        }
    }

    #[test]
    fn sums_parser_returns_none_for_empty_input() {
        assert!(parse_sums_installer_hash("").is_none());
        assert!(parse_sums_installer_hash("no lines here\n").is_none());
    }

    /// A crafted `expectedChecksum` used to panic the mismatch message:
    /// `&provided_hex[..12]` slices at byte 12, which can fall inside a
    /// multibyte UTF-8 character. The length/prefix check does not require hex.
    #[test]
    fn short_digest_never_splits_a_multibyte_char() {
        let hostile = format!("{}é{}", "a".repeat(11), "b".repeat(52));
        assert_eq!(short_digest(&hostile), format!("{}é", "a".repeat(11)));
        // Plain ASCII digests keep the familiar 12-char abbreviation.
        assert_eq!(short_digest("0123456789abcdef"), "0123456789ab");
    }

    // --- Path confinement for the apply/discard paths ---
    #[test]
    fn confined_staged_path_rejects_files_outside_staging_dir() {
        let dir = staging_dir();
        fs::create_dir_all(&dir).unwrap();
        let inside = dir.join("dental-test-confine-inside.exe");
        fs::write(&inside, b"t").unwrap();

        let outside = std::env::temp_dir().join("dental-confine-outside.exe");
        fs::write(&outside, b"t").unwrap();

        assert!(confined_staged_path(inside.to_str().unwrap()).is_ok());
        assert!(confined_staged_path(outside.to_str().unwrap()).is_err());
        // Traversal that CANONICALISES outside must be refused too.
        let traversal = dir.join("..").join("dental-confine-outside.exe");
        assert!(confined_staged_path(traversal.to_str().unwrap()).is_err());

        let _ = fs::remove_file(&inside);
        let _ = fs::remove_file(&outside);
    }

    // --- boot cleanup vs an in-flight stage: one lock for the staging dir ---

    /// Writes a receipt for `version` plus the other stage artifacts into `dir`.
    fn stage_artifacts(dir: &std::path::Path, version: &str) -> (PathBuf, PathBuf, PathBuf) {
        let receipt = dir.join("stage-receipt.json");
        let log = dir.join("last-update.log");
        let installer = dir.join(format!("Dental.Solutions_{version}_x64-setup.exe"));
        fs::write(
            &receipt,
            serde_json::to_string(&build_stage_receipt(
                version,
                "sha256:x",
                1,
                installer.to_str().unwrap(),
                "relaunch.exe",
                "2.45.0",
            ))
            .unwrap(),
        )
        .unwrap();
        fs::write(&log, "staged").unwrap();
        fs::write(&installer, "installer").unwrap();
        (receipt, log, installer)
    }

    /// The install landed: the receipt describes the running build, so the
    /// staged installer, the log and the receipt itself are dead weight.
    #[test]
    fn settled_cleanup_removes_the_stage_artifacts() {
        let dir = scratch_dir("dental-stage-cleanup");
        let (receipt, log, installer) = stage_artifacts(&dir, "2.46.0");

        assert!(cleanup_staging_dir(&dir, "2.46.0"));
        assert!(!receipt.exists());
        assert!(!log.exists());
        assert!(!installer.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A receipt for a version that is not the running build means a stage is
    /// downloaded/in flight: deleting it would strand the update (the UI would
    /// see "interrupted" even though the installer is on disk).
    #[test]
    fn a_pending_stage_is_never_cleaned_up() {
        let dir = scratch_dir("dental-stage-pending");
        let (receipt, log, installer) = stage_artifacts(&dir, "2.47.0");

        assert!(!cleanup_staging_dir(&dir, "2.46.0"));
        assert!(receipt.exists());
        assert!(log.exists());
        assert!(installer.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// The read-then-delete in cleanup is exactly the window the stage commit
    /// can slip through: it reads the settled receipt, the stage writes the
    /// new one, and cleanup deletes the new one. The staging lock closes it -
    /// cleanup must defer while a stage holds it.
    #[test]
    fn cleanup_defers_to_a_stage_that_holds_the_lock() {
        let dir = scratch_dir("dental-stage-locked");
        let (receipt, log, installer) = stage_artifacts(&dir, "2.46.0");
        let lock = Mutex::new(());

        let held = lock.lock().unwrap();
        assert!(
            !cleanup_staging_dir_locked(&dir, "2.46.0", &lock),
            "cleanup must not run while the stage lock is held"
        );
        assert!(receipt.exists() && log.exists() && installer.exists());
        drop(held);

        assert!(cleanup_staging_dir_locked(&dir, "2.46.0", &lock));
        assert!(!receipt.exists());
        let _ = fs::remove_dir_all(&dir);
    }


    #[test]
    fn the_export_boundary_owns_the_updater_staging_dir() {
        let roots = protected_export_roots(None, None, None);
        assert!(
            roots.contains(&staging_dir()),
            "staging_dir must be a protected export root, got {roots:?}"
        );
    }

    #[test]
    fn staging_dir_files_are_inside_the_protected_roots() {
        let dir = staging_dir();
        fs::create_dir_all(&dir).unwrap();
        let receipt = dir.join("dental-test-stage-receipt.json");
        fs::write(&receipt, b"{}").unwrap();

        assert!(is_inside_roots(
            &protected_export_roots(None, None, None),
            &receipt
        ));
        let _ = fs::remove_file(&receipt);
    }

    #[test]
    fn an_ordinary_export_destination_is_outside_the_protected_roots() {
        let dir = scratch_dir("dental-export-target");
        let target = dir.join("report.csv");
        assert!(!is_inside_roots(
            &protected_export_roots(None, None, None),
            &target
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    // --- update apply: no downgrade, no exit with an unsaved database ---

    #[test]
    fn apply_refuses_a_receipt_that_is_not_newer_than_the_running_build() {
        assert!(ensure_version_is_newer("2.47.0", "2.46.0").is_ok());
        assert!(ensure_version_is_newer("2.46.0", "2.46.0").is_err());
        assert!(ensure_version_is_newer("2.45.0", "2.46.0").is_err());
        // Unparseable versions fall through: the SHA256SUMS chain still holds.
        assert!(ensure_version_is_newer("not-a-version", "2.46.0").is_ok());
    }

    #[test]
    fn apply_is_aborted_when_the_last_database_save_failed() {
        assert!(update_may_exit(Some(false)).is_err());
        assert!(update_may_exit(Some(true)).is_ok());
        // Nothing saved this session: flushNow() had nothing to flush.
        assert!(update_may_exit(None).is_ok());
    }

    // --- backup rotation names: only the files db_backup_file writes ---

    #[test]
    fn rotation_backup_names_accept_the_scheduler_stamp() {
        assert!(is_rotation_backup_name(
            "dental_solutions.sqlite.20261207-120000.bak",
            "dental_solutions"
        ));
    }

    /// The updater's safety copy lives beside the database with the same
    /// prefix. A prefix-only check let the webview delete it right before an
    /// update needed it.
    #[test]
    fn rotation_backup_names_reject_the_pre_update_safety_backup() {
        assert!(!is_rotation_backup_name(
            "dental_solutions.sqlite.pre-update-2.46.0-20261207-120000.bak",
            "dental_solutions"
        ));
    }

    #[test]
    fn rotation_backup_names_reject_foreign_and_malformed_names() {
        for name in [
            "other.bak",
            "dental_solutions.sqlite.bak",              // no stamp
            "dental_solutions.sqlite.2026120-120000.bak", // short date
            "dental_solutions.sqlite.20261207-12000a.bak", // non-digit
            "dental_solutions.sqlite.20261207-120000.bak.tmp",
            "dental_solutions.sqlite.20261207-120000.BAK",
            "..\\x.bak",
            "x.bak/",
        ] {
            assert!(
                !is_rotation_backup_name(name, "dental_solutions"),
                "{name} must not be treated as a rotation backup"
            );
        }
    }

    // --- factory reset: every derivative copy of the database goes too ---

    #[test]
    fn purgeable_backup_names_cover_every_copy_of_the_database() {
        for name in [
            "dental_solutions.sqlite.20261207-120000.bak",
            "dental_solutions.sqlite.pre-update-2.46.0-20261207-120000.bak",
            "dental_solutions.sqlite.20261207-120000.bak.tmp",
            "dental_solutions.sqlite.premigration",
        ] {
            assert!(
                is_purgeable_backup_name(name, "dental_solutions"),
                "{name} is a copy of the database and must be purged"
            );
        }
    }

    #[test]
    fn purgeable_backup_names_never_match_the_live_database_or_foreign_files() {
        for name in [
            "dental_solutions.sqlite", // the live database itself
            "dental_solutions.sqlite-wal",
            "dental_solutions.sqlite-journal",
            "other.bak",
            "other.sqlite.20261207-120000.bak",
            "..\\dental_solutions.sqlite.20261207-120000.bak",
        ] {
            assert!(
                !is_purgeable_backup_name(name, "dental_solutions"),
                "{name} must not be deleted by the purge"
            );
        }
    }

    #[test]
    fn purge_backup_files_deletes_the_copies_and_keeps_the_database() {
        let dir = scratch_dir("dental-backup-purge");
        fs::write(dir.join("dental_solutions.sqlite"), b"live").unwrap();
        fs::write(dir.join("dental_solutions.sqlite.20261207-120000.bak"), b"old").unwrap();
        fs::write(
            dir.join("dental_solutions.sqlite.pre-update-2.46.0-20261207-120000.bak"),
            b"old",
        )
        .unwrap();
        fs::write(dir.join("dental_solutions.sqlite.premigration"), b"old").unwrap();
        fs::write(dir.join("other.bak"), b"keep").unwrap();

        let removed = purge_backup_files(&dir, "dental_solutions");

        assert_eq!(removed, 3, "one copy per derivative name, nothing else");
        assert!(dir.join("dental_solutions.sqlite").is_file());
        assert!(dir.join("other.bak").is_file());
        assert!(!dir.join("dental_solutions.sqlite.20261207-120000.bak").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn unsigned_installer_fails_signature_check() {
        let tmp = std::env::temp_dir().join("dental-solutions-test-unsigned.bin");
        fs::write(&tmp, b"this is not a valid signed installer").unwrap();
        let res = verify_authenticode(&tmp);
        let _ = fs::remove_file(&tmp);
        // Print the exact reason so a failure on a CI runner shows what the
        // signature command actually reported (revocation checks, catalog
        // view, PowerShell availability) rather than an opaque assert.
        if let Err(ref e) = res {
            eprintln!("verify_authenticode rejected the unsigned file with: {e}");
        }
        assert!(
            res.is_err(),
            "an unsigned file must not pass Authenticode verification"
        );
    }

    #[test]
    fn merges_lost_custom_pricing_into_a_non_empty_live_table_once() {
        let dir = scratch_dir("dental-pricing-recovery-v2");
        let live = dir.join("dental_solutions.sqlite");
        let backup = dir.join("dental_solutions.sqlite.pre-update-2.48.29-20261228-174954.bak");
        let seed = dir.join("pricing-recovery.json");

        let schema = "CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                      CREATE TABLE labs (id TEXT PRIMARY KEY, name TEXT NOT NULL);
                      CREATE TABLE case_types (id TEXT PRIMARY KEY, name TEXT NOT NULL);
                      CREATE TABLE lab_pricing_overrides (
                        id TEXT PRIMARY KEY, lab_id TEXT NOT NULL, case_type_id TEXT NOT NULL,
                        case_type_name TEXT, standard_price REAL NOT NULL, custom_price REAL NOT NULL,
                        discount_percentage REAL, effective_date TEXT, created_at TEXT NOT NULL,
                        FOREIGN KEY (lab_id) REFERENCES labs(id) ON DELETE CASCADE,
                        FOREIGN KEY (case_type_id) REFERENCES case_types(id) ON DELETE CASCADE
                      );";
        let parents = "INSERT INTO labs VALUES ('lab-1', 'Clinic One');
                       INSERT INTO case_types VALUES ('ct-1', 'PFM');";
        let backup_parents = format!("{parents} INSERT INTO labs VALUES ('lab-deleted', 'Deleted Clinic');");
        let overrides = "INSERT INTO lab_pricing_overrides VALUES
                         ('lpo-1', 'lab-1', 'ct-1', 'PFM', 1000, 750, 0, '2026-10-30', '2026-10-30 14:49'),
                         ('lpo-orphan', 'lab-deleted', 'ct-1', 'PFM', 1000, 500, 0, NULL, '2026-10-30 14:49');";

        // A post-loss backup holds only a newly created override (the client
        // scenario), while an older .bak and the seed still have lost rows.
        {
            let c = Connection::open(&backup).unwrap();
            c.execute_batch(&format!("{schema} {backup_parents} {overrides}")).unwrap();
        }
        {
            let c = Connection::open(&live).unwrap();
            c.execute_batch(&format!(
                "{schema} {parents} INSERT INTO lab_pricing_overrides VALUES \
                 ('lpo-new', 'lab-1', 'ct-1', 'PFM', 1000, 999, 0, '2026-12-29', '2026-12-29 08:56')"
            ))
            .unwrap();
        }
        fs::write(
            &seed,
            r#"[{"id":"lpo-2","lab_id":"lab-1","case_type_id":"ct-1","case_type_name":"PFM","standard_price":1000,"custom_price":800,"discount_percentage":0,"effective_date":"2026-11-02","created_at":"2026-11-02 16:57"}]"#,
        )
        .unwrap();

        let mut conn = Connection::open(&live).unwrap();
        restore_lost_pricing_overrides(&mut conn, &live, Some(seed.clone()));
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM lab_pricing_overrides", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 3, "missing rows from backup and seed must be merged");
        let new_price: f64 = conn
            .query_row(
                "SELECT custom_price FROM lab_pricing_overrides WHERE id = 'lpo-new'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(new_price, 999.0, "existing live rows must not be clobbered");
        let seed_price: f64 = conn
            .query_row(
                "SELECT custom_price FROM lab_pricing_overrides WHERE id = 'lpo-2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(seed_price, 800.0);
        let marker: String = conn
            .query_row(
                "SELECT value FROM app_meta WHERE key = ?1",
                [PRICING_RECOVERY_MARKER_V2],
                |r| r.get(0),
            )
            .unwrap();
        assert!(marker.parse::<i64>().is_ok(), "marker stores newest backup timestamp");

        // A later intentional deletion must stay deleted (one-time recovery).
        conn.execute("DELETE FROM lab_pricing_overrides WHERE id = 'lpo-1'", []).unwrap();
        drop(conn);
        let mut conn = Connection::open(&live).unwrap();
        restore_lost_pricing_overrides(&mut conn, &live, Some(seed));
        let gone: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM lab_pricing_overrides WHERE id = 'lpo-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(gone, 0, "recovery must not resurrect intentionally deleted rows");
        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }
}

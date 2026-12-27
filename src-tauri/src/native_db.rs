//! Native SQLite service with WAL journaling (L1 large-database workstream).
//!
//! The existing `DbState` commands treat the database file as an opaque blob
//! owned by sql.js in the webview. This module adds a real, persistent
//! `rusqlite::Connection` that can apply incremental SQL deltas, serve bounded
//! paged reads, run maintenance and produce verified copies — the building
//! blocks for handling databases far larger than the whole-file WASM engine.
//!
//! It is additive: no existing persistence path changes until L1b wires it in
//! behind a verified fallback to whole-file saves.

use rusqlite::{params_from_iter, types::{Value as SqlValue, ValueRef}, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Holds the open native connection and its canonical path.
#[derive(Default)]
pub struct NativeDbState {
    conn: Mutex<Option<Connection>>,
    path: Mutex<Option<PathBuf>>,
}

/// One parameterized SQL statement in a delta batch.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct NativeStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<JsonValue>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct NativeDbStats {
    pub path: String,
    pub journal_mode: String,
    pub page_count: i64,
    pub freelist_count: i64,
    pub integrity: String,
    pub size_bytes: u64,
    pub vacuumed: bool,
}

fn json_to_sql(v: &JsonValue) -> SqlValue {
    match v {
        JsonValue::Null => SqlValue::Null,
        JsonValue::Bool(b) => SqlValue::Integer(i64::from(*b)),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(u) = n.as_u64() {
                SqlValue::Integer(u as i64)
            } else {
                SqlValue::Real(n.as_f64().unwrap_or(0.0))
            }
        }
        JsonValue::String(s) => SqlValue::Text(s.clone()),
        other => SqlValue::Text(other.to_string()),
    }
}

/// Only DML and savepoint control are accepted in a delta batch. Arbitrary
/// PRAGMA/ATTACH/VACUUM/DROP statements never come from the syncer and must
/// not be reachable through the IPC surface.
fn validate_delta_sql(sql: &str) -> Result<(), String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() || trimmed.contains(';') || trimmed.contains("--") || trimmed.contains("/*") {
        return Err("native_db: empty, multi-statement or commented SQL rejected".into());
    }
    let verb = trimmed.split_whitespace().next().unwrap_or("").to_ascii_uppercase();
    match verb.as_str() {
        "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "SAVEPOINT" | "RELEASE" | "ROLLBACK" => Ok(()),
        other => Err(format!("native_db: statement verb '{other}' is not allowed in a delta batch")),
    }
}

/// Apply WAL pragmas once per connection. `mmap_size` is best-effort: some
/// filesystems refuse it, and that must not fail database open.
pub fn configure_connection(conn: &Connection) -> Result<String, String> {
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("native_db: cannot enable WAL: {e}"))?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| format!("native_db: cannot set synchronous: {e}"))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| format!("native_db: cannot enable foreign keys: {e}"))?;
    conn.pragma_update(None, "busy_timeout", 5_000)
        .map_err(|e| format!("native_db: cannot set busy_timeout: {e}"))?;
    conn.pragma_update(None, "cache_size", -32_768)
        .map_err(|e| format!("native_db: cannot set cache_size: {e}"))?;
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|e| format!("native_db: cannot set temp_store: {e}"))?;
    let _ = conn.pragma_update(None, "mmap_size", 268_435_456_i64);
    conn.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))
        .map_err(|e| format!("native_db: cannot read journal_mode: {e}"))
}

/// Open (creating if needed) a native SQLite file in WAL mode.
pub fn open_native_db(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("native_db: cannot create parent dir: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("native_db: cannot open {}: {e}", path.display()))?;
    let mode = configure_connection(&conn)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(format!("native_db: expected WAL mode, got '{mode}'"));
    }
    Ok(conn)
}

/// Apply a batch of parameterized statements atomically. A failure in any
/// statement rolls back the entire batch, so a partial delta can never be
/// mistaken for a committed save.
pub fn apply_statements(conn: &mut Connection, stmts: &[NativeStatement]) -> Result<usize, String> {
    let tx = conn.transaction().map_err(|e| format!("native_db: begin failed: {e}"))?;
    let mut applied = 0usize;
    for stmt in stmts {
        validate_delta_sql(&stmt.sql)?;
        let params: Vec<SqlValue> = stmt.params.iter().map(json_to_sql).collect();
        tx.execute(&stmt.sql, params_from_iter(params.iter()))
            .map_err(|e| format!("native_db: statement failed: {e}"))?;
        applied += 1;
    }
    tx.commit().map_err(|e| format!("native_db: commit failed: {e}"))?;
    Ok(applied)
}

fn validate_identifier(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || name.as_bytes()[0].is_ascii_digit()
    {
        return Err(format!("native_db: invalid identifier '{name}'"));
    }
    Ok(())
}

/// Reject SQL fragments that could escape the single SELECT statement.
fn validate_clause(clause: &str) -> Result<(), String> {
    if clause.len() > 1_000
        || clause.contains(';')
        || clause.contains("--")
        || clause.contains("/*")
        || clause.contains("*/")
    {
        return Err("native_db: unsafe clause".into());
    }
    let upper = clause.to_ascii_uppercase();
    for forbidden in [
        "ATTACH", "DETACH", "PRAGMA", "INSERT", "UPDATE", "DELETE", "DROP", "UNION", "VACUUM", "LOAD_EXTENSION",
    ] {
        if upper.contains(forbidden) {
            return Err(format!("native_db: forbidden keyword '{forbidden}' in clause"));
        }
    }
    Ok(())
}

/// Bounded, column-typed paged read. Returns at most 500 rows so a large
/// table never materializes as a full JSON array in the webview.
pub fn query_page(
    conn: &Connection,
    table: &str,
    where_sql: Option<&str>,
    order_sql: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<JsonMap<String, JsonValue>>, String> {
    validate_identifier(table)?;
    let exists: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )
        .map_err(|e| format!("native_db: table lookup failed: {e}"))?;
    if exists == 0 {
        return Err(format!("native_db: unknown table '{table}'"));
    }
    let limit = limit.clamp(1, 500);
    let offset = offset.max(0);
    let mut sql = format!("SELECT * FROM \"{table}\"");
    if let Some(w) = where_sql {
        validate_clause(w)?;
        sql.push_str(" WHERE ");
        sql.push_str(w);
    }
    if let Some(o) = order_sql {
        validate_clause(o)?;
        sql.push_str(" ORDER BY ");
        sql.push_str(o);
    }
    sql.push_str(" LIMIT ?1 OFFSET ?2");

    let mut stmt = conn.prepare(&sql).map_err(|e| format!("native_db: prepare failed: {e}"))?;
    let names: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let rows = stmt
        .query_map([limit, offset], |row| row_to_json(row, &names))
        .map_err(|e| format!("native_db: query failed: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("native_db: row decode failed: {e}"))?);
    }
    Ok(out)
}

fn row_to_json(row: &rusqlite::Row<'_>, names: &[String]) -> rusqlite::Result<JsonMap<String, JsonValue>> {
    let mut map = JsonMap::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        let value = match row.get_ref(i)? {
            ValueRef::Null => JsonValue::Null,
            ValueRef::Integer(n) => JsonValue::from(n),
            ValueRef::Real(f) => JsonValue::from(f),
            ValueRef::Text(t) => JsonValue::String(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Blob(b) => JsonValue::String(format!("blob:{} bytes", b.len())),
        };
        map.insert(name.clone(), value);
    }
    Ok(map)
}

/// Collect stats plus a `quick_check` integrity result.
pub fn db_stats(conn: &Connection, path: &Path) -> Result<NativeDbStats, String> {
    let journal_mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(|e| format!("native_db: journal_mode failed: {e}"))?;
    let page_count: i64 = conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|e| format!("native_db: page_count failed: {e}"))?;
    let freelist_count: i64 = conn
        .pragma_query_value(None, "freelist_count", |row| row.get(0))
        .map_err(|e| format!("native_db: freelist_count failed: {e}"))?;
    let integrity: String = conn
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|e| format!("native_db: quick_check failed: {e}"))?;
    let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(NativeDbStats {
        path: path.to_string_lossy().to_string(),
        journal_mode,
        page_count,
        freelist_count,
        integrity,
        size_bytes,
        vacuumed: false,
    })
}

/// `PRAGMA optimize`, compact when freelist exceeds 15%, checkpoint WAL.
/// Never removes safety checks or fsync; WAL stays enabled afterwards.
pub fn maintenance(conn: &Connection, path: &Path) -> Result<NativeDbStats, String> {
    conn.execute_batch("PRAGMA optimize;")
        .map_err(|e| format!("native_db: optimize failed: {e}"))?;
    let page_count: i64 = conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|e| format!("native_db: page_count failed: {e}"))?;
    let freelist_count: i64 = conn
        .pragma_query_value(None, "freelist_count", |row| row.get(0))
        .map_err(|e| format!("native_db: freelist_count failed: {e}"))?;
    let vacuumed = page_count > 0 && freelist_count * 100 / page_count > 15;
    if vacuumed {
        conn.execute_batch("VACUUM;")
            .map_err(|e| format!("native_db: vacuum failed: {e}"))?;
    }
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| format!("native_db: wal checkpoint failed: {e}"))?;
    let mut stats = db_stats(conn, path)?;
    stats.vacuumed = vacuumed;
    Ok(stats)
}

/// Online `VACUUM INTO` copy — an internally consistent SQLite file even while
/// the WAL is active. Returns the destination size in bytes.
pub fn vacuum_into(conn: &Connection, dest: &Path) -> Result<u64, String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("native_db: cannot create backup dir: {e}"))?;
    }
    let escaped = dest.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))
        .map_err(|e| format!("native_db: vacuum into failed: {e}"))?;
    fs::metadata(dest)
        .map(|m| m.len())
        .map_err(|e| format!("native_db: backup missing after vacuum into: {e}"))
}

/// Read-only integrity check of an arbitrary SQLite file (e.g. a desktop
/// `.bak` rotation copy). Never opens the file read-write, so checking a
/// backup cannot alter its bytes or create WAL sidecars.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct NativeFileCheck {
    pub path: String,
    pub integrity: String,
    pub page_count: i64,
    pub size_bytes: u64,
}

pub fn verify_file(path: &Path) -> Result<NativeFileCheck, String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("native_db: cannot open {}: {e}", path.display()))?;
    let integrity: String = conn
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|e| format!("native_db: quick_check failed for {}: {e}", path.display()))?;
    if !integrity.eq_ignore_ascii_case("ok") {
        return Err(format!("native_db: backup failed quick_check: {integrity}"));
    }
    let page_count: i64 = conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|e| format!("native_db: page_count failed: {e}"))?;
    let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(NativeFileCheck {
        path: path.to_string_lossy().to_string(),
        integrity,
        page_count,
        size_bytes,
    })
}

// ---- Tauri commands ------------------------------------------------------

#[tauri::command]
pub fn native_db_open(state: tauri::State<'_, NativeDbState>, path: Option<String>) -> Result<NativeDbStats, String> {
    let target = match path {
        Some(p) => PathBuf::from(p),
        None => {
            let existing = state.path.lock().unwrap().clone();
            existing.ok_or_else(|| "native_db: no path configured".to_string())?
        }
    };
    let conn = open_native_db(&target)?;
    let stats = db_stats(&conn, &target)?;
    *state.conn.lock().unwrap() = Some(conn);
    *state.path.lock().unwrap() = Some(target);
    Ok(stats)
}

#[tauri::command]
pub fn native_db_apply(state: tauri::State<'_, NativeDbState>, statements: Vec<NativeStatement>) -> Result<usize, String> {
    let mut guard = state.conn.lock().unwrap();
    let conn = guard.as_mut().ok_or_else(|| "native_db: not open".to_string())?;
    apply_statements(conn, &statements)
}

#[tauri::command]
pub fn native_db_query_page(
    state: tauri::State<'_, NativeDbState>,
    table: String,
    where_sql: Option<String>,
    order_sql: Option<String>,
    limit: i64,
    offset: i64,
) -> Result<Vec<JsonMap<String, JsonValue>>, String> {
    let guard = state.conn.lock().unwrap();
    let conn = guard.as_ref().ok_or_else(|| "native_db: not open".to_string())?;
    query_page(conn, &table, where_sql.as_deref(), order_sql.as_deref(), limit, offset)
}

#[tauri::command]
pub fn native_db_stats(state: tauri::State<'_, NativeDbState>) -> Result<NativeDbStats, String> {
    let guard = state.conn.lock().unwrap();
    let conn = guard.as_ref().ok_or_else(|| "native_db: not open".to_string())?;
    let path = state.path.lock().unwrap().clone().ok_or_else(|| "native_db: no path".to_string())?;
    db_stats(conn, &path)
}

#[tauri::command]
pub fn native_db_maintenance(state: tauri::State<'_, NativeDbState>) -> Result<NativeDbStats, String> {
    let guard = state.conn.lock().unwrap();
    let conn = guard.as_ref().ok_or_else(|| "native_db: not open".to_string())?;
    let path = state.path.lock().unwrap().clone().ok_or_else(|| "native_db: no path".to_string())?;
    maintenance(conn, &path)
}

#[tauri::command]
pub fn native_db_backup(state: tauri::State<'_, NativeDbState>, dest: String) -> Result<u64, String> {
    let guard = state.conn.lock().unwrap();
    let conn = guard.as_ref().ok_or_else(|| "native_db: not open".to_string())?;
    vacuum_into(conn, Path::new(&dest))
}

#[tauri::command]
pub fn native_db_verify_file(path: String) -> Result<NativeFileCheck, String> {
    verify_file(Path::new(&path))
}

#[tauri::command]
pub fn native_db_close(state: tauri::State<'_, NativeDbState>) -> Result<(), String> {
    if let Some(conn) = state.conn.lock().unwrap().take() {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    *state.path.lock().unwrap() = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_path(ext: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("dental_native_db_{}_{}.{ext}", std::process::id(), n))
    }

    fn cleanup(path: &Path) {
        let _ = fs::remove_file(path);
        let mut wal = path.to_string_lossy().into_owned();
        wal.push_str("-wal");
        let _ = fs::remove_file(&wal);
        let mut shm = path.to_string_lossy().into_owned();
        shm.push_str("-shm");
        let _ = fs::remove_file(&shm);
    }

    fn stmt(sql: &str, params: Vec<JsonValue>) -> NativeStatement {
        NativeStatement {
            sql: sql.to_string(),
            params,
        }
    }

    #[test]
    fn wal_mode_and_delta_apply_persist_across_reopen() {
        let path = temp_path("sqlite");
        cleanup(&path);
        let mut conn = open_native_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);")
            .unwrap();
        let applied = apply_statements(
            &mut conn,
            &[
                stmt("INSERT INTO items (id, name) VALUES (?1, ?2)", vec![1.into(), "one".into()]),
                stmt("UPDATE items SET name = ?1 WHERE id = ?2", vec!["uno".into(), 1.into()]),
                stmt("INSERT INTO items (id, name) VALUES (?1, ?2)", vec![2.into(), "two".into()]),
            ],
        )
        .unwrap();
        assert_eq!(applied, 3);
        let stats = db_stats(&conn, &path).unwrap();
        assert_eq!(stats.journal_mode.to_ascii_lowercase(), "wal");
        assert_eq!(stats.integrity, "ok");
        drop(conn);

        let reopened = open_native_db(&path).unwrap();
        let rows = query_page(&reopened, "items", None, Some("id ASC"), 10, 0).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["name"], JsonValue::String("uno".into()));
        assert_eq!(rows[1]["name"], JsonValue::String("two".into()));
        drop(reopened);
        cleanup(&path);
    }

    #[test]
    fn delta_batch_is_atomic_on_failure() {
        let path = temp_path("sqlite");
        cleanup(&path);
        let mut conn = open_native_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);")
            .unwrap();
        let err = apply_statements(
            &mut conn,
            &[
                stmt("INSERT INTO items (id, name) VALUES (?1, ?2)", vec![1.into(), "one".into()]),
                stmt("INSERT INTO items (id, name) VALUES (?1, ?2)", vec![2.into(), "one".into()]),
            ],
        );
        assert!(err.is_err());
        let rows = query_page(&conn, "items", None, None, 10, 0).unwrap();
        assert!(rows.is_empty());
        // Dangerous verbs are rejected before execution.
        assert!(apply_statements(&mut conn, &[stmt("ATTACH DATABASE 'x' AS y", vec![])]).is_err());
        assert!(apply_statements(&mut conn, &[stmt("DELETE FROM items; DROP TABLE items", vec![])]).is_err());
        drop(conn);
        cleanup(&path);
    }

    #[test]
    fn paged_query_bounds_and_validation() {
        let path = temp_path("sqlite");
        cleanup(&path);
        let mut conn = open_native_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);").unwrap();
        let mut batch = Vec::new();
        for i in 1..=6 {
            batch.push(stmt("INSERT INTO items (id, name) VALUES (?1, ?2)", vec![i.into(), format!("n{i}").into()]));
        }
        apply_statements(&mut conn, &batch).unwrap();

        let page = query_page(&conn, "items", Some("id >= 2"), Some("id DESC"), 2, 1).unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0]["id"], JsonValue::from(5));
        assert_eq!(page[1]["id"], JsonValue::from(4));
        assert!(query_page(&conn, "items; DROP TABLE items", None, None, 10, 0).is_err());
        assert!(query_page(&conn, "items", Some("id = 1 UNION SELECT 1"), None, 10, 0).is_err());
        assert!(query_page(&conn, "missing_table", None, None, 10, 0).is_err());
        // limit is clamped to 500, offset to >= 0
        assert_eq!(query_page(&conn, "items", None, None, 9999, -5).unwrap().len(), 6);
        drop(conn);
        cleanup(&path);
    }

    #[test]
    fn verify_file_read_only_accepts_valid_backup_and_rejects_corrupt() {
        let path = temp_path("sqlite");
        let corrupt = temp_path("bad.sqlite");
        cleanup(&path);
        cleanup(&corrupt);
        let mut conn = open_native_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY);").unwrap();
        apply_statements(&mut conn, &[stmt("INSERT INTO items (id) VALUES (?1)", vec![1.into()])]).unwrap();
        let copied = vacuum_into(&conn, &corrupt).unwrap();
        assert!(copied > 0);
        let check = verify_file(&corrupt).unwrap();
        assert_eq!(check.integrity, "ok");
        assert!(check.page_count > 0);
        assert_eq!(check.size_bytes, copied);
        drop(conn);

        // Garbage bytes after the header must not pass quick_check.
        fs::write(&corrupt, vec![0u8; 4096]).unwrap();
        assert!(verify_file(&corrupt).is_err());
        cleanup(&path);
        cleanup(&corrupt);
    }

    #[test]
    fn maintenance_compacts_and_vacuum_into_returns_readable_copy() {
        let path = temp_path("sqlite");
        let backup = temp_path("bak.sqlite");
        cleanup(&path);
        cleanup(&backup);
        let mut conn = open_native_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT);")
            .unwrap();
        let mut batch = Vec::new();
        for i in 1..=200 {
            batch.push(stmt("INSERT INTO items (id, payload) VALUES (?1, ?2)", vec![i.into(), "x".repeat(200).into()]));
        }
        apply_statements(&mut conn, &batch).unwrap();
        apply_statements(&mut conn, &[stmt("DELETE FROM items WHERE id > 10", vec![])]).unwrap();

        let copied = vacuum_into(&conn, &backup).unwrap();
        assert!(copied > 0);
        let copy_conn = open_native_db(&backup).unwrap();
        assert_eq!(query_page(&copy_conn, "items", None, None, 500, 0).unwrap().len(), 10);
        drop(copy_conn);

        let stats = maintenance(&conn, &path).unwrap();
        assert_eq!(stats.integrity, "ok");
        assert!(stats.vacuumed);
        assert_eq!(stats.journal_mode.to_ascii_lowercase(), "wal");
        drop(conn);
        cleanup(&path);
        cleanup(&backup);
    }
}

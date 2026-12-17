//! Google Drive backups - the sealed Google credential store, the OAuth
//! device-flow commands and the Drive folder/object commands.
//!
//! Credentials never cross the IPC boundary: the webview starts the device
//! flow and receives a user code, while the refresh/access tokens are sealed
//! with DPAPI in the app data directory - the same custody `jarvis_ai` uses for
//! the provider keys. `gdrive_status` answers presence only.
//!
//! The device flow is Google's "TV and limited input device" flow: the user
//! enters a short code at google.com/device while this module polls the token
//! endpoint. Access tokens are reused until their expiry (minus a 60 s safety
//! margin) and refreshed with the sealed refresh token, re-sealing the store.
//!
//! The backups live in ONE folder in the user's own Drive ("Dental Solutions
//! Backups"), created on first use - there is no bucket, project or other
//! infrastructure for the operator to name. The `drive.file` scope is the
//! narrowest one that allows it: the app can only see the files it created.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// Sealed credentials live beside the database in the OS app-data directory.
const STORE_FILE: &str = "gdrive-credentials.bin";
/// Magic of a sealed credential file, so a foreign file is never mistaken for
/// (or unsealed as) credentials.
const SEALED_MAGIC: &[u8; 4] = b"GDRV";
const DEVICE_CODE_ENDPOINT: &str = "https://oauth2.googleapis.com/device/code";
const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
/// The narrowest Drive scope: files this app created, nothing else in the
/// user's Drive is visible to it.
const STORAGE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
/// The one folder every backup goes into; created on first use.
const BACKUP_FOLDER_NAME: &str = "Dental Solutions Backups";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Every call to Google is bounded; a hung request must not hang the UI.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// An access token is treated as expired this long before Google says it is,
/// so a request that starts just under the wire cannot fail mid-flight.
const EXPIRY_MARGIN_MS: i64 = 60_000;

/// The sealed credential file's JSON body.
///
/// Everything except the client id is optional: a half-finished connection
/// stores only what it has, and an older file keeps parsing after a field is
/// added.
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct GdriveCredentials {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub access_token: Option<String>,
    /// Unix milliseconds; already includes the safety margin.
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub email: Option<String>,
    /// The backup folder, resolved once and reused: every call would
    /// otherwise spend a Drive request finding it again.
    #[serde(default)]
    pub folder_id: Option<String>,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    // The sealed tokens share this directory with the database and the
    // provider keys: keep the inherited ACL from letting a second local user
    // read the ciphertext (or replace it).
    crate::dir_guard::harden_private_dir(&dir)?;
    Ok(dir.join(STORE_FILE))
}

// ---- DPAPI seal/unseal (the same custody as jarvis_ai's provider keys) ----

/// Encrypt credential material for this Windows user account.
///
/// DPAPI ties the ciphertext to the signed-in account, so a copied file is
/// useless on another machine or profile. Non-Windows builds keep the plain
/// bytes (the app ships for Windows).
#[cfg(target_os = "windows")]
fn seal(bytes: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };
    let mut input = bytes.to_vec();
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &data_in,
            windows::core::PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
        .map_err(|e| format!("cannot seal the Google credentials: {e}"))?;
        let out = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(data_out.pbData as *mut _)));
        Ok(out)
    }
}

#[cfg(target_os = "windows")]
fn unseal(bytes: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };
    let mut input = bytes.to_vec();
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &data_in,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
        .map_err(|e| format!("cannot read the Google credentials: {e}"))?;
        let out = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(data_out.pbData as *mut _)));
        Ok(out)
    }
}

#[cfg(not(target_os = "windows"))]
fn seal(bytes: &[u8]) -> Result<Vec<u8>, String> {
    Ok(bytes.to_vec())
}

#[cfg(not(target_os = "windows"))]
fn unseal(bytes: &[u8]) -> Result<Vec<u8>, String> {
    Ok(bytes.to_vec())
}

fn read_credentials(app: &AppHandle) -> GdriveCredentials {
    let Ok(path) = store_path(app) else {
        return GdriveCredentials::default();
    };
    let Ok(raw) = fs::read(&path) else {
        return GdriveCredentials::default();
    };
    if !raw.starts_with(SEALED_MAGIC) {
        return GdriveCredentials::default();
    }
    match unseal(&raw[SEALED_MAGIC.len()..]) {
        Ok(plain) => serde_json::from_slice(&plain).unwrap_or_default(),
        // Not readable for this user (copied file, other account): the
        // credentials are gone, and the next write replaces the file.
        Err(_) => GdriveCredentials::default(),
    }
}

/// Replaces the credential file atomically: a crash mid-write must never
/// leave a half-written file that no sign-in could unseal.
fn write_credentials(app: &AppHandle, credentials: &GdriveCredentials) -> Result<(), String> {
    let path = store_path(app)?;
    let tmp = path.with_extension("bin.tmp");
    let body = serde_json::to_vec(credentials)
        .map_err(|e| format!("cannot encode the Google credentials: {e}"))?;
    let sealed = seal(&body)?;
    let mut out = Vec::with_capacity(SEALED_MAGIC.len() + sealed.len());
    out.extend_from_slice(SEALED_MAGIC);
    out.extend_from_slice(&sealed);
    fs::write(&tmp, out).map_err(|e| format!("cannot write the Google credentials: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("cannot save the Google credentials: {e}"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("cannot build the HTTPS client: {e}"))
}

// ---- pure helpers (unit-tested) ----

/// `application/x-www-form-urlencoded` encoding, std-only.
fn form_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn device_form(client_id: &str) -> String {
    format!(
        "client_id={}&scope={}",
        form_encode(client_id),
        form_encode(STORAGE_SCOPE)
    )
}

/// The optional `client_secret` parameter of a token request.
///
/// Google's limited-input-device clients may require the secret alongside the
/// id; a client without one sends nothing, and a public client stays valid.
fn secret_param(client_secret: Option<&str>) -> String {
    match client_secret.map(str::trim).filter(|s| !s.is_empty()) {
        Some(secret) => format!("&client_secret={}", form_encode(secret)),
        None => String::new(),
    }
}

fn token_form(client_id: &str, client_secret: Option<&str>, device_code: &str) -> String {
    format!(
        "client_id={}&device_code={}&grant_type={}{}",
        form_encode(client_id),
        form_encode(device_code),
        form_encode(DEVICE_GRANT),
        secret_param(client_secret)
    )
}

fn refresh_form(client_id: &str, client_secret: Option<&str>, refresh_token: &str) -> String {
    format!(
        "client_id={}&refresh_token={}&grant_type=refresh_token{}",
        form_encode(client_id),
        form_encode(refresh_token),
        secret_param(client_secret)
    )
}

/// Unix milliseconds at which the token must be treated as expired, with the
/// safety margin already subtracted.
fn expiry_from(now_ms: i64, expires_in: u64) -> i64 {
    now_ms + (expires_in as i64) * 1000 - EXPIRY_MARGIN_MS
}

#[derive(Debug, Clone, PartialEq)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// Seconds, as Google reported them.
    pub expires_in: u64,
}

fn oauth_error_message(error: &str, description: Option<&str>) -> String {
    let detail = description.map(str::trim).filter(|d| !d.is_empty());
    match (error, detail) {
        ("access_denied", _) => "The Google sign-in was cancelled.".into(),
        ("expired_token", _) => "The sign-in code expired. Start the connection again.".into(),
        ("invalid_client", _) => {
            "Google rejected the OAuth client id. Check it in Settings.".into()
        }
        ("invalid_grant", _) => {
            "Google no longer accepts this sign-in. Connect the account again.".into()
        }
        (_, Some(detail)) => format!("Google refused the request: {detail}"),
        (error, None) => format!("Google refused the request: {error}"),
    }
}

/// A token endpoint answer that carries an access token.
fn parse_token_response(json: &str) -> Result<TokenResponse, String> {
    let value: serde_json::Value = serde_json::from_str(json)
        .map_err(|_| "Google sent an unreadable token answer.".to_string())?;
    if let Some(error) = value["error"].as_str() {
        return Err(oauth_error_message(
            error,
            value["error_description"].as_str(),
        ));
    }
    let access_token = value["access_token"]
        .as_str()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Google's token answer had no access token.".to_string())?
        .to_string();
    let refresh_token = value["refresh_token"]
        .as_str()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string);
    Ok(TokenResponse {
        access_token,
        refresh_token,
        expires_in: value["expires_in"].as_u64().unwrap_or(3600),
    })
}

#[derive(Debug, PartialEq)]
pub enum PollOutcome {
    Pending,
    Connected(TokenResponse),
}

/// Maps a token-endpoint answer while polling the device flow.
///
/// `authorization_pending` and `slow_down` are Google's "the user has not
/// finished yet" signals, not failures; anything else is a real error.
fn poll_outcome(json: &str) -> Result<PollOutcome, String> {
    let value: serde_json::Value = serde_json::from_str(json)
        .map_err(|_| "Google sent an unreadable answer while waiting for the sign-in.".to_string())?;
    match value["error"].as_str() {
        Some("authorization_pending") | Some("slow_down") => Ok(PollOutcome::Pending),
        Some(error) => Err(oauth_error_message(
            error,
            value["error_description"].as_str(),
        )),
        None => parse_token_response(json).map(PollOutcome::Connected),
    }
}

/// A non-2xx OAuth answer, in words an operator can act on.
fn google_http_error(status: u16, body: &str) -> String {
    let value: serde_json::Value =
        serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let error = value["error"].as_str().unwrap_or_default();
    if !error.is_empty() {
        return oauth_error_message(error, value["error_description"].as_str());
    }
    match status {
        400 => "Google did not understand the sign-in request.".into(),
        401 | 403 => "Google rejected the OAuth client id. Check it in Settings.".into(),
        404 => "Google's sign-in service was not found.".into(),
        429 => "Google is rate-limiting the sign-in. Try again in a minute.".into(),
        500..=599 => "Google's sign-in service is having trouble. Try again later.".into(),
        _ => format!("Google refused the sign-in request (HTTP {status})."),
    }
}

// ---- Drive API (pure helpers) ----

/// The Drive v3 JSON API host, and the separate upload host.
const DRIVE_API: &str = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3";

/// Percent-encoding for one URL path segment (RFC 3986 unreserved set only).
///
/// Unlike `form_encode`, a space becomes `%20`, not `+`, and `/` becomes
/// `%2F` so a whole object name stays a single path segment.
fn path_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The URL of one Drive file's metadata or media (without `?alt=media`).
fn file_url(file_id: &str) -> String {
    format!("{DRIVE_API}/files/{}", path_encode(file_id.trim()))
}

/// Finds the backup folder: by name, folder type, and not in the trash.
fn folder_query() -> String {
    format!(
        "name = '{}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        BACKUP_FOLDER_NAME
    )
}

/// Lists this app's backups inside `folder_id`, newest first.
fn list_query(folder_id: &str) -> String {
    format!(
        "'{}' in parents and trashed = false and name contains '.dentalbackup'",
        folder_id.trim()
    )
}

/// Lists the two-way sync objects inside `folder_id`.
///
/// Sync packages (`.dsync`) and retention manifests (`.applied.json`) share
/// the SAME folder as the backups - there is one folder per install - but
/// neither name contains `.dentalbackup`, so the backup query can never see
/// them. Keeping the two queries apart also protects sync history from the
/// backup retention, which deletes whatever the backup list shows.
fn sync_list_query(folder_id: &str) -> String {
    format!(
        "'{}' in parents and trashed = false and (name contains '.dsync' or name contains '.applied.json')",
        folder_id.trim()
    )
}

/// The backup's file name is a display label, not a path: reject the empty
/// name and anything that would read as a path before a request is built.
fn validate_file_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("The backup file name is missing.".into());
    }
    if name.contains('/') || name.contains('\\') || name.split('.').any(|segment| segment == "..") {
        return Err("That backup file name is not valid.".into());
    }
    Ok(name)
}

/// The id of one Drive item, as the webview sent it: ids are opaque tokens,
/// never paths, so only emptiness and length are checked.
fn validate_file_id(id: &str) -> Result<&str, String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 256 || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')) {
        return Err("That is not a Google Drive backup id.".into());
    }
    Ok(id)
}

/// A non-2xx Drive answer, in words an operator can act on. The raw JSON body
/// is never surfaced.
fn drive_http_error(status: u16) -> String {
    match status {
        400 => "Google Drive did not understand the request (400).".into(),
        401 => "The Google sign-in expired. Connect the Google account again (401).".into(),
        403 => "This Google account is not allowed to use Drive (403).".into(),
        404 => "The backup is no longer in Google Drive (404).".into(),
        429 => "Google Drive is rate-limiting the requests. Try again in a minute (429).".into(),
        500..=599 => format!("Google Drive is having trouble (HTTP {status}). Try again later."),
        _ => format!("Google Drive refused the request (HTTP {status})."),
    }
}

// ---- commands ----

/// What the webview needs to show the code and start polling.
#[derive(Serialize)]
pub struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_url: String,
    expires_in: u64,
    interval: u64,
}

#[tauri::command]
pub async fn gdrive_connect_start(client_id: String) -> Result<DeviceCode, String> {
    let client_id = client_id.trim();
    if client_id.is_empty() || client_id.len() > 512 {
        return Err("Enter the Google OAuth client id first.".into());
    }
    let client = http_client()?;
    let response = client
        .post(DEVICE_CODE_ENDPOINT)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(device_form(client_id))
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(google_http_error(status, &body));
    }
    let value: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| "Google sent an unreadable device-code answer.".to_string())?;
    let device_code = value["device_code"].as_str().unwrap_or_default().to_string();
    let user_code = value["user_code"].as_str().unwrap_or_default().to_string();
    if device_code.is_empty() || user_code.is_empty() {
        return Err("Google's device-code answer was missing the code.".into());
    }
    let verification_url = value["verification_url"]
        .as_str()
        .or_else(|| value["verification_uri"].as_str())
        .unwrap_or("https://www.google.com/device")
        .to_string();
    Ok(DeviceCode {
        device_code,
        user_code,
        verification_url,
        expires_in: value["expires_in"].as_u64().unwrap_or(1800),
        interval: value["interval"].as_u64().unwrap_or(5).max(1),
    })
}

/// Poll result: `pending` until the user finishes at google.com/device,
/// `connected` once the tokens have been sealed.
#[derive(Serialize)]
pub struct ConnectPoll {
    status: &'static str,
}

#[tauri::command]
pub async fn gdrive_connect_poll(
    app: AppHandle,
    client_id: String,
    client_secret: Option<String>,
    device_code: String,
) -> Result<ConnectPoll, String> {
    let client_id = client_id.trim();
    let device_code = device_code.trim();
    let client_secret = client_secret.unwrap_or_default();
    if client_id.is_empty() || device_code.is_empty() {
        return Err("Start the Google connection again.".into());
    }
    let client = http_client()?;
    let response = client
        .post(TOKEN_ENDPOINT)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(token_form(client_id, Some(&client_secret), device_code))
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google: {e}"))?;
    let body = response.text().await.unwrap_or_default();
    match poll_outcome(&body)? {
        PollOutcome::Pending => Ok(ConnectPoll { status: "pending" }),
        PollOutcome::Connected(token) => {
            let mut credentials = read_credentials(&app);
            credentials.client_id = client_id.to_string();
            /* Kept for the refresh that happens hours later: the webview will
               not be asked for it again. */
            if !client_secret.trim().is_empty() {
                credentials.client_secret = Some(client_secret.trim().to_string());
            }
            credentials.access_token = Some(token.access_token);
            if token.refresh_token.is_some() {
                credentials.refresh_token = token.refresh_token;
            }
            credentials.expires_at = Some(expiry_from(now_ms(), token.expires_in));
            write_credentials(&app, &credentials)?;
            Ok(ConnectPoll { status: "connected" })
        }
    }
}

#[derive(Serialize)]
pub struct GdriveStatus {
    connected: bool,
}

/// Presence only - the webview never receives a token or an email.
#[tauri::command]
pub fn gdrive_status(app: AppHandle) -> Result<GdriveStatus, String> {
    let credentials = read_credentials(&app);
    let connected = credentials
        .refresh_token
        .as_deref()
        .map(|token| !token.trim().is_empty())
        .unwrap_or(false);
    Ok(GdriveStatus { connected })
}

#[tauri::command]
pub fn gdrive_disconnect(app: AppHandle) -> Result<(), String> {
    let path = store_path(&app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot remove the Google credentials: {e}")),
    }
}

/// A valid access token for the Google APIs.
///
/// Reuses the cached token while it is inside its lifetime, otherwise trades
/// the sealed refresh token for a new one and re-seals the store. The Drive
/// object commands call this; nothing in the webview ever sees the token.
pub(crate) async fn access_token(app: &AppHandle) -> Result<String, String> {
    let mut credentials = read_credentials(app);
    if let (Some(token), Some(expires_at)) = (credentials.access_token.clone(), credentials.expires_at)
    {
        if expires_at > now_ms() {
            return Ok(token);
        }
    }
    let refresh_token = credentials
        .refresh_token
        .clone()
        .filter(|token| !token.trim().is_empty())
        .ok_or_else(|| "Not connected to Google Drive.".to_string())?;
    if credentials.client_id.is_empty() {
        return Err("The Google OAuth client id is missing.".into());
    }
    let client = http_client()?;
    let response = client
        .post(TOKEN_ENDPOINT)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(refresh_form(
            &credentials.client_id,
            credentials.client_secret.as_deref(),
            &refresh_token,
        ))
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google: {e}"))?;
    let body = response.text().await.unwrap_or_default();
    let token = match parse_token_response(&body) {
        Ok(token) => token,
        Err(err) => {
            /* `invalid_grant` means the refresh token is dead (revoked, or
               expired by Google). Keeping it would leave the card saying
               "Connected" while every action fails, so the store is cleared
               and the UI asks for a fresh sign-in. A transient error (network,
               rate limit) keeps the token for the next attempt. */
            if body.contains("invalid_grant") {
                let mut cleared = credentials.clone();
                cleared.refresh_token = None;
                cleared.access_token = None;
                cleared.expires_at = None;
                let _ = write_credentials(app, &cleared);
            }
            return Err(err);
        }
    };
    credentials.access_token = Some(token.access_token.clone());
    credentials.expires_at = Some(expiry_from(now_ms(), token.expires_in));
    if let Some(refresh_token) = token.refresh_token {
        credentials.refresh_token = Some(refresh_token);
    }
    write_credentials(app, &credentials)?;
    Ok(token.access_token)
}

/// Drops the cached access token after Google refused it (401).
///
/// The refresh token stays: the next call refreshes. Without this a rejected
/// token sat in the store until its expiry, so every action in that window
/// failed with the same 401 and nothing ever asked for a new one.
fn forget_access_token(app: &AppHandle) {
    let mut credentials = read_credentials(app);
    if credentials.access_token.is_none() {
        return;
    }
    credentials.access_token = None;
    credentials.expires_at = None;
    let _ = write_credentials(app, &credentials);
}

// ---- Drive folder and files ----

/// One backup file in the Drive folder.
#[derive(Serialize)]
pub struct CloudFile {
    id: String,
    name: String,
    size: u64,
    updated: String,
}

#[derive(Serialize)]
pub struct CloudFileList {
    files: Vec<CloudFile>,
}

#[derive(Serialize)]
pub struct DriveFolder {
    id: String,
    name: String,
}

/// Finds the backup folder, creating it on first use. Shared by every file
/// command so they all act inside the SAME folder.
///
/// The id is cached in the sealed store once found: it changes only if the
/// user deletes the folder (then the cached id 404s and it is resolved again).
async fn resolve_folder(app: &AppHandle, client: &reqwest::Client, token: &str) -> Result<String, String> {
    let cached = read_credentials(app).folder_id.filter(|id| !id.trim().is_empty());
    if let Some(id) = cached {
        return Ok(id);
    }
    let response = client
        .get(format!(
            "{DRIVE_API}/files?fields=files(id)&q={}",
            form_encode(&folder_query())
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if status == 401 {
        forget_access_token(app);
    }
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    let body = response.text().await.unwrap_or_default();
    let value: serde_json::Value =
        serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    if let Some(id) = value["files"]
        .as_array()
        .and_then(|files| files.first())
        .and_then(|file| file["id"].as_str())
    {
        let mut credentials = read_credentials(app);
        credentials.folder_id = Some(id.to_string());
        let _ = write_credentials(app, &credentials);
        return Ok(id.to_string());
    }

    let response = client
        .post(format!("{DRIVE_API}/files?fields=id"))
        .bearer_auth(token)
        .json(&serde_json::json!({
            "name": BACKUP_FOLDER_NAME,
            "mimeType": "application/vnd.google-apps.folder",
        }))
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if status == 401 {
        forget_access_token(app);
    }
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    let body = response.text().await.unwrap_or_default();
    let value: serde_json::Value =
        serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    let id = value["id"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "Google Drive did not return the backup folder.".to_string())?;
    let mut credentials = read_credentials(app);
    credentials.folder_id = Some(id.clone());
    let _ = write_credentials(app, &credentials);
    Ok(id)
}

/// Ensures the backup folder exists and reports it (the Settings card).
#[tauri::command]
pub async fn gdrive_ensure_folder(app: AppHandle) -> Result<DriveFolder, String> {
    let token = access_token(&app).await?;
    let client = http_client()?;
    let id = resolve_folder(&app, &client, &token).await?;
    Ok(DriveFolder {
        id,
        name: BACKUP_FOLDER_NAME.to_string(),
    })
}

#[derive(Serialize)]
pub struct UploadedFile {
    id: String,
    name: String,
    size: u64,
}

/// Uploads the already-sealed `.dentalbackup` bytes (base64 from the webview)
/// into the backup folder: what leaves the machine is ciphertext only.
#[tauri::command]
pub async fn gdrive_upload(
    app: AppHandle,
    name: String,
    bytes_b64: String,
) -> Result<UploadedFile, String> {
    let name = validate_file_name(&name)?;
    let bytes = crate::base64_decode(&bytes_b64)?;
    if bytes.is_empty() {
        return Err("The backup is empty; nothing was uploaded.".into());
    }
    let size = bytes.len() as u64;
    let token = access_token(&app).await?;
    let client = http_client()?;
    let folder = resolve_folder(&app, &client, &token).await?;

    /* multipart/related: the file's metadata, then its bytes. Drive's media
       upload takes no metadata, so a plain POST could not say which folder
       the file belongs in. */
    let boundary = format!("dsw{}", now_ms());
    let metadata = serde_json::json!({ "name": name, "parents": [folder] });
    let mut body: Vec<u8> = Vec::with_capacity(bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!("--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(&bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());

    let response = client
        .post(format!(
            "{DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,name,size"
        ))
        .bearer_auth(&token)
        .header(
            "Content-Type",
            format!("multipart/related; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    let body = response.text().await.unwrap_or_default();
    let value: serde_json::Value =
        serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    Ok(UploadedFile {
        id: value["id"].as_str().unwrap_or_default().to_string(),
        name: value["name"].as_str().unwrap_or(name).to_string(),
        size: value["size"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or(size),
    })
}

/// The files in the folder, newest first. `kind = "sync"` lists the two-way
/// sync objects instead of the backups (they share the folder); anything else
/// is the backups. A missing `kind` keeps every existing caller unchanged.
#[tauri::command]
pub async fn gdrive_list(app: AppHandle, kind: Option<String>) -> Result<CloudFileList, String> {
    let token = access_token(&app).await?;
    let client = http_client()?;
    let folder = resolve_folder(&app, &client, &token).await?;
    let query = match kind.as_deref() {
        Some("sync") => sync_list_query(&folder),
        _ => list_query(&folder),
    };
    let response = client
        .get(format!(
            "{DRIVE_API}/files?fields=files(id,name,size,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=50&q={}",
            form_encode(&query)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    let body = response.text().await.unwrap_or_default();
    let value: serde_json::Value =
        serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    let files = value["files"]
        .as_array()
        .map(|files| {
            files
                .iter()
                .map(|file| CloudFile {
                    id: file["id"].as_str().unwrap_or_default().to_string(),
                    name: file["name"].as_str().unwrap_or_default().to_string(),
                    size: file["size"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0),
                    updated: file["modifiedTime"].as_str().unwrap_or_default().to_string(),
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(CloudFileList { files })
}

#[derive(Serialize)]
pub struct DownloadedFile {
    bytes_b64: String,
}

#[tauri::command]
pub async fn gdrive_download(app: AppHandle, file_id: String) -> Result<DownloadedFile, String> {
    let file_id = validate_file_id(&file_id)?;
    let token = access_token(&app).await?;
    let client = http_client()?;
    let response = client
        .get(format!("{}?alt=media", file_url(file_id)))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if status == 401 {
        forget_access_token(&app);
    }
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Cannot read the backup from Google Drive: {e}"))?;
    Ok(DownloadedFile {
        bytes_b64: crate::base64_encode(&bytes),
    })
}

#[tauri::command]
pub async fn gdrive_delete(app: AppHandle, file_id: String) -> Result<(), String> {
    let file_id = validate_file_id(&file_id)?;
    let token = access_token(&app).await?;
    let client = http_client()?;
    let response = client
        .delete(file_url(file_id))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("Cannot reach Google Drive: {e}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(drive_http_error(status));
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_device_code_request_names_the_storage_scope() {
        let form = device_form("abc.apps.googleusercontent.com");
        assert!(form.contains("client_id=abc.apps.googleusercontent.com"));
        // The plan's shorthand `scope=devstorage.read_write` cannot appear
        // literally: the real request carries the full scope URL, form-encoded.
        // drive.file: only the files this app creates are visible to it.
        assert!(form.contains("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file"));
    }

    #[test]
    fn a_client_secret_is_sent_only_when_the_client_has_one() {
        let with = token_form("id.apps.googleusercontent.com", Some("s3cret"), "dev-code");
        assert!(with.contains("client_secret=s3cret"));
        let without = token_form("id.apps.googleusercontent.com", None, "dev-code");
        assert!(!without.contains("client_secret"));
        // Whitespace is the empty field the settings input leaves behind.
        assert!(!token_form("id", Some("  "), "dev-code").contains("client_secret"));
        // The refresh later in the day carries it too.
        assert!(refresh_form("id", Some("s3cret"), "1//r").contains("client_secret=s3cret"));
    }

    #[test]
    fn a_token_response_keeps_the_refresh_token_and_an_expiry() {
        let json = r#"{"access_token":"ya29","refresh_token":"1//r","expires_in":3599}"#;
        let token = parse_token_response(json).unwrap();
        assert_eq!(token.refresh_token.as_deref(), Some("1//r"));
        assert_eq!(expiry_from(1_000, token.expires_in), 1_000 + 3_599_000 - 60_000);
    }

    #[test]
    fn a_pending_authorization_maps_to_pending() {
        assert_eq!(
            poll_outcome(r#"{"error":"authorization_pending"}"#).unwrap(),
            PollOutcome::Pending
        );
        assert_eq!(
            poll_outcome(r#"{"error":"slow_down"}"#).unwrap(),
            PollOutcome::Pending
        );
        assert!(matches!(
            poll_outcome(r#"{"access_token":"ya29","expires_in":3599}"#).unwrap(),
            PollOutcome::Connected(_)
        ));
    }

    #[test]
    fn a_file_id_is_one_encoded_path_segment() {
        assert_eq!(
            file_url("1AbC_d-ef"),
            "https://www.googleapis.com/drive/v3/files/1AbC_d-ef"
        );
        // Ids are opaque tokens, never paths: a traversal is refused.
        assert!(validate_file_id("../../secrets").is_err());
        assert!(validate_file_id("").is_err());
    }

    #[test]
    fn the_folder_and_list_queries_stay_inside_our_own_files() {
        let folder = folder_query();
        assert!(folder.contains("Dental Solutions Backups"));
        assert!(folder.contains("application/vnd.google-apps.folder"));
        assert!(folder.contains("trashed = false"));
        // The listing is scoped to the folder, so another app's files in the
        // same Drive can never appear in the restore list.
        let list = list_query("folder-1");
        assert!(list.contains("'folder-1' in parents"));
        assert!(list.contains(".dentalbackup"));
    }

    #[test]
    fn the_sync_listing_is_its_own_family() {
        let sync = sync_list_query("folder-1");
        assert!(sync.contains("'folder-1' in parents"));
        assert!(sync.contains(".dsync"));
        assert!(sync.contains(".applied.json"));
        // Never the backups: the backup retention deletes what its list shows.
        assert!(!sync.contains(".dentalbackup"));
    }

    #[test]
    fn a_missing_backup_reads_as_missing() {
        let message = drive_http_error(404);
        assert_eq!(message, "The backup is no longer in Google Drive (404).");
        // Never the raw JSON error body.
        assert!(!message.contains('{'));
    }
}

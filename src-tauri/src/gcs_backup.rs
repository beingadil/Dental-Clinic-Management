//! Google Cloud Storage backups - the sealed Google credential store and the
//! OAuth device-flow commands.
//!
//! Credentials never cross the IPC boundary: the webview starts the device
//! flow and receives a user code, while the refresh/access tokens are sealed
//! with DPAPI in the app data directory - the same custody `jarvis_ai` uses for
//! the provider keys. `gcs_status` answers presence only.
//!
//! The device flow is Google's "TV and limited input device" flow: the user
//! enters a short code at google.com/device while this module polls the token
//! endpoint. Access tokens are reused until their expiry (minus a 60 s safety
//! margin) and refreshed with the sealed refresh token, re-sealing the store.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// Sealed credentials live beside the database in the OS app-data directory.
const STORE_FILE: &str = "gcs-credentials.bin";
/// Magic of a sealed credential file, so a foreign file is never mistaken for
/// (or unsealed as) credentials.
const SEALED_MAGIC: &[u8; 4] = b"GCS1";
const DEVICE_CODE_ENDPOINT: &str = "https://oauth2.googleapis.com/device/code";
const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
/// The narrowest scope that can read and write backup objects.
const STORAGE_SCOPE: &str = "https://www.googleapis.com/auth/devstorage.read_write";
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
pub struct GcsCredentials {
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

fn read_credentials(app: &AppHandle) -> GcsCredentials {
    let Ok(path) = store_path(app) else {
        return GcsCredentials::default();
    };
    let Ok(raw) = fs::read(&path) else {
        return GcsCredentials::default();
    };
    if !raw.starts_with(SEALED_MAGIC) {
        return GcsCredentials::default();
    }
    match unseal(&raw[SEALED_MAGIC.len()..]) {
        Ok(plain) => serde_json::from_slice(&plain).unwrap_or_default(),
        // Not readable for this user (copied file, other account): the
        // credentials are gone, and the next write replaces the file.
        Err(_) => GcsCredentials::default(),
    }
}

/// Replaces the credential file atomically: a crash mid-write must never
/// leave a half-written file that no sign-in could unseal.
fn write_credentials(app: &AppHandle, credentials: &GcsCredentials) -> Result<(), String> {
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
pub async fn gcs_connect_start(client_id: String) -> Result<DeviceCode, String> {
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
pub async fn gcs_connect_poll(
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
pub struct GcsStatus {
    connected: bool,
}

/// Presence only - the webview never receives a token or an email.
#[tauri::command]
pub fn gcs_status(app: AppHandle) -> Result<GcsStatus, String> {
    let credentials = read_credentials(&app);
    let connected = credentials
        .refresh_token
        .as_deref()
        .map(|token| !token.trim().is_empty())
        .unwrap_or(false);
    Ok(GcsStatus { connected })
}

#[tauri::command]
pub fn gcs_disconnect(app: AppHandle) -> Result<(), String> {
    let path = store_path(&app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot remove the Google credentials: {e}")),
    }
}

/// A valid access token for the GCS JSON API.
///
/// Reuses the cached token while it is inside its lifetime, otherwise trades
/// the sealed refresh token for a new one and re-seals the store. The GCS
/// object commands call this; nothing in the webview ever sees the token.
#[allow(dead_code)] // consumed by the GCS object commands (Task 2)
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
        .ok_or_else(|| "Not connected to Google Cloud Storage.".to_string())?;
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
    let token = parse_token_response(&body)?;
    credentials.access_token = Some(token.access_token.clone());
    credentials.expires_at = Some(expiry_from(now_ms(), token.expires_in));
    if let Some(refresh_token) = token.refresh_token {
        credentials.refresh_token = Some(refresh_token);
    }
    write_credentials(app, &credentials)?;
    Ok(token.access_token)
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
        assert!(form.contains(
            "scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdevstorage.read_write"
        ));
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
}

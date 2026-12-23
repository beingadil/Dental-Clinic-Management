//! Jarvis AI transport — every LLM call goes through Rust.
//!
//! AGENTS.md is explicit: LLM API calls and API keys live inside Tauri
//! commands, never in the React layer. The webview builds the request (system
//! prompt, tool schemas, conversation) and hands it here; this module owns the
//! keys on disk and the HTTPS call to the provider.
//!
//! What the frontend can never do again: read a key, print a key, keep one in
//! localStorage, or POST to a provider itself. `jarvis_ai_keys_present` answers
//! presence (an id list) only — a key value never crosses the IPC boundary in
//! either direction.
//!
//! UI actions are emitted, not executed: a `navigate` / `fillForm` tool call
//! becomes a `jarvis-ui-action` event that `JarvisProvider` applies to React
//! state, exactly as AGENTS.md describes. The event is not a blind channel:
//! the call is validated against the UI's own view/form allowlists, stamped
//! with a per-process nonce the listener checks, and audit-logged before it
//! is emitted.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Keys live beside the database in the OS app-data directory, never in the
/// webview's storage. The file holds `{ "keys": { "groq": "…" } }`.
const STORE_FILE: &str = "jarvis-ai.json";

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct JarvisAiStore {
    #[serde(default)]
    keys: BTreeMap<String, String>,
    /// The base URL each non-built-in key was saved for. A key is only ever
    /// sent to its own endpoint: the webview supplies `baseUrl` on every
    /// request, and that must not be able to redirect a stored key.
    #[serde(default)]
    endpoints: BTreeMap<String, String>,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    store_path_in(&dir)
}

/// Resolves the key-store file inside `dir`, creating and restricting the
/// directory first: the sealed keys must never be born into an inherited,
/// possibly world-readable ACL.
fn store_path_in(dir: &Path) -> Result<PathBuf, String> {
    crate::dir_guard::prepare_private_dir(dir)?;
    Ok(dir.join(STORE_FILE))
}

/// Magic of an encrypted key file. A file that still starts with `{` is the
/// legacy plaintext store; it keeps working and is re-encrypted on next write.
const SEALED_MAGIC: &[u8; 4] = b"JAI1";

/// Encrypt key material for this Windows user account (DPAPI).
///
/// The file used to be plaintext JSON: any process running as the same user -
/// or a copied profile folder - could read the provider keys. DPAPI ties the
/// ciphertext to the signed-in account, so a copied file is useless elsewhere.
/// Non-Windows builds keep the plain bytes (the app ships for Windows).
#[cfg(target_os = "windows")]
fn protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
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
        .map_err(|e| format!("cannot protect the AI key file: {e}"))?;
        let out = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(data_out.pbData as *mut _)));
        Ok(out)
    }
}

#[cfg(target_os = "windows")]
fn unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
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
        .map_err(|e| format!("cannot read the AI key file: {e}"))?;
        let out = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(data_out.pbData as *mut _)));
        Ok(out)
    }
}

#[cfg(not(target_os = "windows"))]
fn protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    Ok(bytes.to_vec())
}

#[cfg(not(target_os = "windows"))]
fn unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    Ok(bytes.to_vec())
}

/// Reads the key store from `path`.
///
/// A missing file is an empty store (first run). Anything else - an I/O
/// error, a sealed file this account cannot unprotect, corrupt JSON - is an
/// ERROR, never an empty store: the callers read-modify-write, so pretending
/// "no keys" here would make the next key edit silently delete every other
/// provider key.
fn read_store_at(path: &Path) -> Result<JarvisAiStore, String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(JarvisAiStore::default()),
        Err(e) => return Err(format!("cannot read the AI key file: {e}")),
    };
    let body = if raw.starts_with(SEALED_MAGIC) {
        unprotect(&raw[SEALED_MAGIC.len()..])?
    } else {
        raw // legacy plaintext JSON
    };
    serde_json::from_slice::<JarvisAiStore>(&body)
        .map_err(|e| format!("the AI key file is corrupt: {e}"))
}

/// Writes `bytes` to `path` through a sibling temp file, fsyncing before the
/// rename: a power loss can leave the old file or the new one, never a
/// half-written store under the real name.
fn write_file_durably(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("jarvis-ai.json");
    let tmp = path.with_file_name(format!("{name}.tmp"));
    {
        let mut f = crate::dir_guard::create_private_file(&tmp).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("cannot write AI key file: {e}")
        })?;
        if let Err(e) = f.write_all(bytes) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("cannot write AI key file: {e}"));
        }
        if let Err(e) = f.sync_all() {
            let _ = fs::remove_file(&tmp);
            return Err(format!("cannot flush AI key file: {e}"));
        }
    }
    fs::rename(&tmp, path).map_err(|e| format!("cannot save AI key file: {e}"))
}

/// Replaces the key store at `path`.
///
/// The store being replaced is kept as `<file>.bak` first: if the main file
/// is ever corrupt or unreadable, the backup is the last known-good copy of
/// every provider key.
fn write_store_at(path: &Path, store: &JarvisAiStore) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    let sealed = protect(&body)?;
    let mut out = Vec::with_capacity(SEALED_MAGIC.len() + sealed.len());
    out.extend_from_slice(SEALED_MAGIC);
    out.extend_from_slice(&sealed);

    if path.is_file() {
        let previous =
            fs::read(path).map_err(|e| format!("cannot read the previous AI key file: {e}"))?;
        write_file_durably(&path.with_extension("json.bak"), &previous)?;
    }
    write_file_durably(path, &out)
}

fn read_store(app: &AppHandle) -> Result<JarvisAiStore, String> {
    read_store_at(&store_path(app)?)
}

/// Read-modify-write one provider entry. Split from the command so the
/// "a failed read must not rewrite the file" contract is testable on disk.
///
/// `base_url` is the endpoint the operator saved the key for. It is stored
/// beside the key; `None` keeps an existing pin (rotating a key must not
/// silently unpin the provider), and clearing the key clears the pin too.
fn set_key_at(
    path: &Path,
    id: &str,
    key: &str,
    base_url: Option<&str>,
) -> Result<bool, String> {
    let mut store = read_store_at(path)?;
    if key.is_empty() {
        store.keys.remove(id);
        store.endpoints.remove(id);
    } else {
        // Built-in ids are pinned in code; a stored endpoint for them would
        // only be misleading.
        if let Some(raw) = base_url.filter(|_| pinned_url(id).is_none()) {
            store.endpoints.insert(id.to_string(), normalize_endpoint(raw)?);
        }
        store.keys.insert(id.to_string(), key.to_string());
    }
    write_store_at(path, &store)?;
    Ok(!key.is_empty())
}

fn clear_key_at(path: &Path, id: &str) -> Result<(), String> {
    let mut store = read_store_at(path)?;
    store.keys.remove(id);
    store.endpoints.remove(id);
    write_store_at(path, &store)
}

/// Provider ids are fixed, lowercase slugs — never a path or a URL.
fn normalize_provider_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty() || id.len() > 32 {
        return Err("invalid provider id".into());
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("invalid provider id".into());
    }
    Ok(id)
}

/// Stores a provider key on disk. An empty key clears it.
///
/// `base_url` is the endpoint the key belongs to (the custom provider's URL).
/// It is saved with the key so a later request cannot redirect that key to
/// another host; built-in providers are pinned in Rust and ignore it.
#[tauri::command]
pub fn jarvis_ai_set_key(
    app: AppHandle,
    provider_id: String,
    key: String,
    base_url: Option<String>,
) -> Result<bool, String> {
    let id = normalize_provider_id(&provider_id)?;
    let trimmed = key.trim();
    if trimmed.len() > 512 {
        return Err("API key is implausibly long".into());
    }
    set_key_at(&store_path(&app)?, &id, trimmed, base_url.as_deref())
}

#[tauri::command]
pub fn jarvis_ai_clear_key(app: AppHandle, provider_id: String) -> Result<(), String> {
    let id = normalize_provider_id(&provider_id)?;
    clear_key_at(&store_path(&app)?, &id)
}

/// Which providers have a key. Presence only — values never leave Rust.
#[tauri::command]
pub fn jarvis_ai_keys_present(app: AppHandle) -> Result<Vec<String>, String> {
    Ok(read_store(&app)?.keys.keys().cloned().collect())
}

/// The webview sends camelCase keys — `baseUrl`, `extraHeaders` — exactly as
/// `JarvisProviderRef` is written in `src/services/jarvisAi.ts`. Tauri converts
/// only the TOP-LEVEL command argument names; nested struct fields are plain
/// serde, which is case-sensitive. Without `rename_all` the required `base_url`
/// never matched, so every `jarvis_chat` invoke was rejected during
/// deserialization, `jarvisChat` swallowed the rejection and returned null, and
/// the assistant said "couldn't reach the AI" on every request while the key was
/// perfectly valid. The browser preview masked it: the dev bridge calls the
/// provider from the Vite process and never deserializes this struct.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRef {
    id: String,
    #[serde(default)]
    name: String,
    base_url: String,
    model: String,
    #[serde(default)]
    priority: u32,
    #[serde(default)]
    extra_headers: BTreeMap<String, String>,
}

/// Deliberately NOT `rename_all = "camelCase"`: the webview sends
/// `tool_call_id` (snake) on tool-result messages, because that is the key the
/// OpenAI-compatible wire format uses. Adding camelCase here would break the
/// agentic loop's second round-trip.
#[derive(Deserialize, Serialize, Clone)]
pub struct ChatMessage {
    role: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct FunctionCall {
    name: String,
    arguments: String,
}

#[derive(Serialize, Clone)]
pub struct ToolCall {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    function: FunctionCall,
}

#[derive(Serialize)]
pub struct ChatReply {
    content: Option<String>,
    tool_calls: Option<Vec<ToolCall>>,
    provider: String,
    provider_name: String,
    error: Option<String>,
    /// The provider's own error text, when it sent one. `error` is a code the
    /// UI can switch on; this is what the provider actually said, so Settings
    /// can show "the model `x` does not exist" instead of a guess.
    detail: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct UiAction {
    action: String,
    target: String,
    data: serde_json::Value,
    /// The per-process secret stamped on every emitted action. The
    /// `JarvisProvider` listener compares it with `jarvis_ui_action_nonce()`
    /// before applying anything, so a blind `emit('jarvis-ui-action', …)`
    /// from another script is ignored. (Narrowing the webview's event-emit
    /// capability is the other half of that boundary.)
    nonce: String,
}

/// File the Rust-emitted UI actions are audited to, in the app data dir.
const UI_ACTION_AUDIT_FILE: &str = "jarvis-ui-actions.log";

/// The canonical view ids the shell can show. MIRROR of `NAV_VIEW_IDS` in
/// `src/services/voiceRegistry.ts` (derived there from the NAV table) - keep
/// both in step. A navigate target outside this list is refused in Rust.
const NAV_VIEW_IDS: [&str; 12] = [
    "dashboard",
    "cases",
    "labs",
    "billing",
    "general_ledger",
    "statements",
    "insights",
    "analytics",
    "catalog",
    "notifications",
    "settings",
    "print-invoices",
];

/// Forms a fill_form action may populate. MIRROR of the `useJarvisForm`
/// registrations in `src/services/jarvisForms.ts` (CaseDetailModal,
/// RecordTransactionModal) - keep both in step.
const FORM_TARGETS: [&str; 2] = ["record-transaction-modal", "case-detail-modal"];

/// Fields one fill_form payload may carry. The forms have a handful; the
/// bound stops a model reply from pushing an unbounded blob into React state.
const MAX_FORM_FIELDS: usize = 32;

/// The per-process nonce the UI-action event is namespaced with.
///
/// Never persisted and never derived from anything the webview supplies:
/// `RandomState` is seeded by the OS per instance. The listener fetches it
/// through `jarvis_ui_action_nonce` once and drops any event carrying a
/// different value.
fn ui_action_nonce() -> &'static str {
    static NONCE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NONCE.get_or_init(|| {
        use std::hash::{BuildHasher, Hasher};
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u32(std::process::id());
        if let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            hasher.write_u128(now.as_nanos());
        }
        format!("{:016x}", hasher.finish())
    })
}

/// What `fillJarvisForm` accepts: a scalar, null, or a flat array of scalars.
/// A nested object is not form data and is refused.
fn is_form_field_value(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::Null | Value::String(_) | Value::Number(_) | Value::Bool(_) => true,
        Value::Array(items) => items.iter().all(|v| {
            matches!(v, Value::Null | Value::String(_) | Value::Number(_) | Value::Bool(_))
        }),
        Value::Object(_) => false,
    }
}

/// Validates one model tool call into a UI action, or refuses it.
///
/// `target` comes from model output and is applied straight to React state,
/// so it is checked against the same allowlists the UI knows: a view id the
/// shell can show and a form that can register. Unknown tool names,
/// malformed arguments and unexpected payload shapes return `None` - nothing
/// is emitted for a call Rust does not fully understand.
fn ui_action_for_call(call: &ToolCall, nonce: &str) -> Option<UiAction> {
    let args: serde_json::Value = serde_json::from_str(&call.function.arguments).ok()?;
    let args = args.as_object()?;
    match call.function.name.as_str() {
        "navigate" => {
            let view = args.get("view")?.as_str()?;
            if !NAV_VIEW_IDS.contains(&view) {
                return None;
            }
            Some(UiAction {
                action: "navigate".into(),
                target: view.to_string(),
                data: serde_json::Value::Null,
                nonce: nonce.to_string(),
            })
        }
        "fillForm" => {
            let target = args.get("target")?.as_str()?;
            if !FORM_TARGETS.contains(&target) {
                return None;
            }
            let data = args.get("data")?.as_object()?;
            if data.len() > MAX_FORM_FIELDS || !data.values().all(is_form_field_value) {
                return None;
            }
            Some(UiAction {
                action: "fill_form".into(),
                target: target.to_string(),
                data: serde_json::Value::Object(data.clone()),
                nonce: nonce.to_string(),
            })
        }
        _ => None,
    }
}

/// Serializes an action for the event only when it carries the nonce the
/// listener is currently expecting. `ui_action_for_call` stamps the process
/// nonce, so a mismatch is a bug - and one that must drop the event rather
/// than apply an action nobody can correlate.
fn ui_action_payload(action: &UiAction, expected_nonce: &str) -> Option<serde_json::Value> {
    if action.nonce != expected_nonce {
        return None;
    }
    serde_json::to_value(action).ok()
}

/// One audit line for an emitted UI action: when, which origin, what kind and
/// target. The form VALUES are deliberately not recorded - they can hold
/// patient names and money amounts, and the audit trail must not become a
/// second copy of the data.
fn ui_action_audit_line(action: &UiAction, stamp: &str) -> String {
    format!(
        "{stamp} origin=jarvis-llm action={} target={}\n",
        action.action, action.target
    )
}

/// Appends one audit line. Best-effort at the caller, but an action that
/// cannot be recorded is not emitted at all (see `emit_ui_action`).
fn append_ui_action_audit(path: &Path, action: &UiAction) -> Result<(), String> {
    use std::io::Write as _;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("cannot open the UI action audit log: {e}"))?;
    file.write_all(ui_action_audit_line(action, &crate::chrono_like_stamp()).as_bytes())
        .map_err(|e| format!("cannot write the UI action audit log: {e}"))
}

/// The nonce the `jarvis-ui-action` payload carries.
///
/// The listener must compare it before applying an action. It is not a trust
/// boundary by itself (a script that can invoke commands can read it too);
/// the boundary is the webview's event-emit capability plus this check.
#[tauri::command]
pub fn jarvis_ui_action_nonce() -> String {
    ui_action_nonce().to_string()
}

/// The machine-readable reason a provider sent, if it sent one.
///
/// OpenAI-compatible APIs answer a rejection with
/// `{"error":{"message":"…","type":"invalid_request_error","code":"model_not_found"}}`.
/// The code is exact and stable; the message is prose a provider rewords
/// whenever it likes. Matching words was always a guess, so the code is read
/// first and the message only speaks when there is no code at all.
fn provider_error_code(body: &str) -> Option<String> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok()?;
    for pointer in ["/error/code", "/error/type", "/code", "/type"] {
        if let Some(code) = parsed.pointer(pointer).and_then(|v| v.as_str()) {
            let trimmed = code.trim().to_ascii_lowercase();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Codes this app can act on: the ids Groq and OpenAI use, plus the variants
/// common OpenAI-compatible gateways emit. Anything unrecognised falls through
/// to the status line and then to the message.
fn classify_code(code: &str) -> Option<&'static str> {
    Some(match code {
        "model_not_found" | "model_not_available" | "model_decommissioned" | "invalid_model" => {
            "invalid_model"
        }
        "rate_limit_exceeded" | "rate_limit_error" | "rate_limited" | "too_many_requests" => {
            "rate_limited"
        }
        "invalid_api_key" | "invalid_authentication" | "authentication_error" | "unauthorized"
        | "permission_denied" => "invalid_key",
        "insufficient_quota" | "insufficient_credit" | "payment_required"
        | "billing_hard_limit_reached" => "insufficient_credit",
        "invalid_request_error" | "invalid_request" | "bad_request" | "context_length_exceeded" => {
            "bad_request"
        }
        _ => return None,
    })
}

/// Why a request failed, in three passes from most to least trustworthy: the
/// provider's structured code, then the HTTP status, then — only when neither
/// says anything — the wording of its message.
///
/// Status alone was never enough: Groq answers a retired model id with 400
/// `model_not_found`, but it uses 400 for a bad tool schema too, and 413 for
/// "request too large for model … on tokens per minute", which is a rate limit
/// wearing a model's name.
fn classify_failure(status: u16, body: &str) -> &'static str {
    if let Some(code) = provider_error_code(body) {
        if let Some(known) = classify_code(&code) {
            return known;
        }
    }
    match status {
        429 => return "rate_limited",
        401 | 403 => return "invalid_key",
        402 => return "insufficient_credit",
        // Not a model problem: the request is bigger than this tier's TPM.
        413 => return "rate_limited",
        500..=599 => return "server_error",
        _ => {}
    }
    // No code and an unremarkable status: the message is all that is left.
    let lower = body.to_ascii_lowercase();
    let mentions = |needle: &str| lower.contains(needle);
    if lower.contains("model")
        && (mentions("does not exist")
            || mentions("not found")
            || mentions("decommission")
            || mentions("invalid model")
            || mentions("no access")
            || mentions("not supported"))
    {
        "invalid_model"
    } else if mentions("rate limit") || mentions("tokens per minute") || mentions("too many requests")
    {
        "rate_limited"
    } else {
        "bad_request"
    }
}

/// The provider's message, trimmed to something a settings panel can show.
fn summarize_provider_error(body: &str) -> String {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let message = parsed
        .as_ref()
        .and_then(|v| v["error"]["message"].as_str())
        .or_else(|| parsed.as_ref().and_then(|v| v["error"].as_str()))
        .or_else(|| parsed.as_ref().and_then(|v| v["message"].as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| body.trim());
    message.chars().take(240).collect()
}

/// Emit the UI half of a tool call so `JarvisProvider` can apply it to React
/// state. The shell still runs the tool itself; this event is the documented
/// Rust → UI channel, not a second executor.
///
/// Hardened against being a blind executor: the call is validated against the
/// UI's own allowlists, stamped with the process nonce, and written to the
/// audit log BEFORE it is emitted. An action that cannot be audited is not
/// emitted - an unaudited AI action is exactly what this path must not be.
fn emit_ui_action(app: &AppHandle, call: &ToolCall) {
    let nonce = ui_action_nonce();
    let Some(action) = ui_action_for_call(call, nonce) else {
        return;
    };
    let Some(payload) = ui_action_payload(&action, nonce) else {
        return;
    };
    if let Ok(dir) = app.path().app_data_dir() {
        if append_ui_action_audit(&dir.join(UI_ACTION_AUDIT_FILE), &action).is_err() {
            return;
        }
    } else {
        return;
    }
    let _ = app.emit("jarvis-ui-action", payload);
}

/// The agentic loop's model request: one chat-completions call, with the same
/// priority-order failover the app had in the webview.
#[tauri::command]
pub async fn jarvis_chat(
    app: AppHandle,
    providers: Vec<ProviderRef>,
    messages: Vec<ChatMessage>,
    tools: Vec<serde_json::Value>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    timeout_ms: Option<u64>,
    tool_choice: Option<String>,
) -> Result<ChatReply, String> {
    let store = read_store(&app)?;
    let mut ordered: Vec<ProviderRef> = providers
        .into_iter()
        .filter(|p| store.keys.contains_key(&p.id.trim().to_ascii_lowercase()))
        .collect();
    ordered.sort_by_key(|p| p.priority);

    let first = ordered.first().cloned();
    if first.is_none() {
        return Ok(ChatReply {
            content: None,
            tool_calls: None,
            provider: "groq".into(),
            provider_name: "Groq".into(),
            error: Some("invalid_key".into()),
            detail: None,
        });
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(1_000, 120_000)))
        .build()
        .map_err(|e| e.to_string())?;

    let mut last_error = "network_error".to_string();
    let mut last_detail: Option<String> = None;
    for provider in &ordered {
        let id = provider.id.trim().to_ascii_lowercase();
        let key = match store.keys.get(&id) {
            Some(k) => k.clone(),
            None => continue,
        };
        // The request URL only confirms: a key is sent to the endpoint saved
        // with it, never to a host the webview names.
        let base = match effective_base_url(&id, &provider.base_url, &store.endpoints) {
            Ok(b) => b,
            Err(_) => {
                last_error = "invalid_provider".into();
                last_detail = None;
                continue;
            }
        };
        let extra_headers = match sanitize_extra_headers(&provider.extra_headers) {
            Ok(h) => h,
            Err(_) => {
                last_error = "invalid_provider".into();
                last_detail = None;
                continue;
            }
        };
        let url = format!("{}/chat/completions", base.trim_end_matches('/'));
        let mut body = serde_json::json!({
            "model": provider.model,
            "temperature": temperature.unwrap_or(0.1),
            "max_tokens": max_tokens.unwrap_or(400),
            "messages": messages,
        });
        if !tools.is_empty() {
            body["tools"] = serde_json::Value::Array(tools.clone());
            body["tool_choice"] = serde_json::Value::String(
                tool_choice.clone().unwrap_or_else(|| "auto".to_string()),
            );
        }

        let mut request = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {key}"))
            .json(&body);
        for (name, value) in &extra_headers {
            request = request.header(name.as_str(), value.as_str());
        }

        let response = match request.send().await {
            Ok(r) => r,
            Err(_) => {
                last_error = "network_error".into();
                last_detail = None;
                continue;
            }
        };
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            last_error = classify_failure(status, &body).to_string();
            last_detail = Some(summarize_provider_error(&body)).filter(|s| !s.is_empty());
            continue;
        }
        let data: serde_json::Value = match response.json().await {
            Ok(v) => v,
            Err(_) => {
                last_error = "server_error".into();
                last_detail = None;
                continue;
            }
        };
        let message = &data["choices"][0]["message"];
        let content = message["content"].as_str().map(|s| s.to_string());
        let tool_calls: Vec<ToolCall> = message["tool_calls"]
            .as_array()
            .map(|calls| {
                calls
                    .iter()
                    .map(|c| ToolCall {
                        id: c["id"].as_str().unwrap_or_default().to_string(),
                        kind: "function".into(),
                        function: FunctionCall {
                            name: c["function"]["name"].as_str().unwrap_or_default().to_string(),
                            arguments: c["function"]["arguments"]
                                .as_str()
                                .unwrap_or("{}")
                                .to_string(),
                        },
                    })
                    .collect()
            })
            .unwrap_or_default();
        for call in &tool_calls {
            emit_ui_action(&app, call);
        }
        return Ok(ChatReply {
            content,
            tool_calls: if tool_calls.is_empty() { None } else { Some(tool_calls) },
            provider: provider.id.clone(),
            provider_name: if provider.name.is_empty() {
                provider.id.clone()
            } else {
                provider.name.clone()
            },
            error: None,
            detail: None,
        });
    }

    let fallback_provider = first.as_ref().map(|p| p.id.clone()).unwrap_or_else(|| "groq".into());
    let fallback_name = first
        .as_ref()
        .map(|p| if p.name.is_empty() { p.id.clone() } else { p.name.clone() })
        .unwrap_or_else(|| "Groq".into());
    Ok(ChatReply {
        content: None,
        tool_calls: None,
        provider: fallback_provider,
        provider_name: fallback_name,
        error: Some(last_error),
        detail: last_detail,
    })
}

#[derive(Serialize)]
pub struct ModelList {
    /// Chat model ids the saved key can use, sorted. Empty when the provider
    /// would not say why it refused — `error` and `detail` carry the reason.
    models: Vec<String>,
    error: Option<String>,
    detail: Option<String>,
}

/// Ids that are on the account but cannot answer a chat request. The picker is
/// for chat, and offering `whisper-large-v3` there only sends the operator into
/// a 400 the moment they pick it.
fn is_chat_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    const NOT_CHAT: [&str; 5] = ["whisper", "tts", "guard", "embed", "rerank"];
    !NOT_CHAT.iter().any(|needle| lower.contains(needle))
}

fn parse_model_list(body: &str) -> Vec<String> {
    let parsed: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let rows = parsed["data"]
        .as_array()
        .or_else(|| parsed["models"].as_array());
    let mut ids: Vec<String> = rows
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row["id"].as_str().or_else(|| row.as_str()))
                .map(str::trim)
                .filter(|id| !id.is_empty() && is_chat_model(id))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    ids
}

/// Which models the saved key can use, asked of the provider itself.
///
/// A hardcoded list is right on the day it is written and wrong within months:
/// Groq retires ids on its own schedule, and a retired id fails every single
/// request. `GET /models` is the only answer that tracks that, and it has to run
/// here because the request carries the key.
/// The canonical host of a built-in provider. Its key was typed for this
/// host, so neither the webview nor the store can move it.
fn pinned_url(id: &str) -> Option<&'static str> {
    match id {
        "groq" => Some("https://api.groq.com/openai/v1"),
        "openrouter" => Some("https://openrouter.ai/api/v1"),
        _ => None,
    }
}

/// Canonical form of a provider base URL: https only, no trailing slash.
///
/// Stored and compared in this form, so `https://api.mine/v1/` and
/// `https://api.mine/v1` are the same endpoint while a different host or path
/// is not. Userinfo is refused: `https://key@host/` is never a provider URL.
fn normalize_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("invalid base url".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "invalid base url".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("invalid base url".into());
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// The base URL a stored key may be sent to.
///
/// The URL arrives from the webview on every request, so honouring it
/// verbatim would let any injected script post the saved key to its own
/// server (`Authorization: Bearer …`). Built-in ids are pinned to their
/// canonical host here, in Rust. Every other id is pinned to the endpoint
/// that was saved with its key: the requested URL may confirm it, never
/// replace it. A key with no saved endpoint has nothing safe to talk to and
/// fails closed.
fn effective_base_url(
    id: &str,
    requested: &str,
    endpoints: &BTreeMap<String, String>,
) -> Result<String, String> {
    if let Some(url) = pinned_url(id) {
        return Ok(url.to_string());
    }
    let stored = endpoints
        .get(id)
        .ok_or_else(|| "no endpoint saved for this provider".to_string())?;
    let stored = normalize_endpoint(stored)?;
    if !requested.trim().is_empty() {
        let asked = normalize_endpoint(requested)?;
        if asked != stored {
            return Err("base url does not match the saved endpoint".into());
        }
    }
    Ok(stored)
}

/// Extra headers the caller may add to a provider request.
///
/// The map comes from the webview. Most names are harmless provider metadata
/// (`HTTP-Referer`, `X-Title`), but the transport owns the headers that decide
/// where a request goes and who it authenticates as: a second
/// `Authorization` can replace the bearer key, `Host` picks another virtual
/// host on the same address, and `Cookie` / `Proxy-Authorization` smuggle
/// other credentials in. Those are refused, not silently dropped, so a
/// misconfigured provider is visible instead of half-working.
fn sanitize_extra_headers(
    headers: &BTreeMap<String, String>,
) -> Result<Vec<(String, String)>, String> {
    const RESERVED: [&str; 10] = [
        "authorization",
        "proxy-authorization",
        "host",
        "cookie",
        "content-length",
        "transfer-encoding",
        "connection",
        "upgrade",
        "expect",
        "te",
    ];
    let mut safe = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty() || RESERVED.contains(&lower.as_str()) {
            return Err(format!("reserved header: {name}"));
        }
        if value.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) {
            return Err(format!("invalid value for header: {name}"));
        }
        safe.push((name.clone(), value.clone()));
    }
    Ok(safe)
}

/// The URL the reachability probe asks: the pinned Groq host, never a caller
/// URL. A probe that honoured the webview's URL would be the same egress
/// primitive the CSP change removes.
fn probe_target() -> String {
    format!(
        "{}/models",
        pinned_url("groq").expect("groq has a pinned base url")
    )
}

/// Keyless reachability probe for the assistant's provider host.
///
/// The webview used to `fetch` api.groq.com itself, which forced the
/// production CSP to allow direct egress to the provider from any script in
/// the page. This request carries no key and no patient data, and the CSP no
/// longer names any provider host.
#[tauri::command]
pub async fn jarvis_probe() -> Result<bool, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;
    // Any HTTP answer (401 without a key included) proves the host is
    // reachable; only a transport error means offline.
    Ok(client.get(probe_target()).send().await.is_ok())
}

#[tauri::command]
pub async fn jarvis_ai_list_models(
    app: AppHandle,
    provider_id: String,
    base_url: String,
    extra_headers: Option<BTreeMap<String, String>>,
) -> Result<ModelList, String> {
    let id = normalize_provider_id(&provider_id)?;
    let store = read_store(&app)?;
    let key = match store.keys.get(&id) {
        Some(k) => k.clone(),
        None => {
            return Ok(ModelList {
                models: Vec::new(),
                error: Some("invalid_key".into()),
                detail: None,
            })
        }
    };
    let base = effective_base_url(&id, &base_url, &store.endpoints)?;
    let extra_headers = sanitize_extra_headers(&extra_headers.unwrap_or_default())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client
        .get(format!("{base}/models"))
        .header("Authorization", format!("Bearer {key}"));
    for (name, value) in &extra_headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = match request.send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(ModelList {
                models: Vec::new(),
                error: Some("network_error".into()),
                detail: Some(summarize_provider_error(&e.to_string())),
            })
        }
    };
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Ok(ModelList {
            models: Vec::new(),
            error: Some(classify_failure(status, &body).into()),
            detail: Some(summarize_provider_error(&body)).filter(|s| !s.is_empty()),
        });
    }
    Ok(ModelList {
        models: parse_model_list(&body),
        error: None,
        detail: None,
    })
}

/// Whisper transcription, also Rust-side: the key must never reach the page,
/// and audio uploads are a plain provider call like any other.
#[tauri::command]
pub async fn jarvis_transcribe(
    app: AppHandle,
    audio_b64: String,
    mime: Option<String>,
) -> Result<Option<String>, String> {
    let store = read_store(&app)?;
    let key = match store.keys.get("groq") {
        Some(k) => k.clone(),
        None => return Ok(None),
    };
    let bytes = crate::base64_decode(&audio_b64)?;
    if bytes.is_empty() {
        return Ok(None);
    }
    let form = reqwest::multipart::Form::new()
        .part(
            "file",
            reqwest::multipart::Part::bytes(bytes)
                .file_name("voice.webm")
                .mime_str(mime.as_deref().unwrap_or("audio/webm"))
                .map_err(|e| e.to_string())?,
        )
        .text("model", "whisper-large-v3-turbo")
        .text("response_format", "text")
        .text("temperature", "0")
        .text("language", "en");

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .post("https://api.groq.com/openai/v1/audio/transcriptions")
        .header("Authorization", format!("Bearer {key}"))
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("transcription request failed: {e}"))?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let text = response.text().await.map_err(|e| e.to_string())?;
    let trimmed = text.trim().to_string();
    Ok(if trimmed.is_empty() { None } else { Some(trimmed) })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pins the payload the webview actually sends. A regression here is
    /// invisible in the browser preview and in every TypeScript test, and shows
    /// up only in the packaged app as a generic network failure.
    #[test]
    fn provider_ref_deserializes_the_webview_payload() {
        let raw = r#"{
            "id": "groq",
            "name": "Groq",
            "baseUrl": "https://api.groq.com/openai/v1",
            "model": "openai/gpt-oss-120b",
            "priority": 1,
            "extraHeaders": { "X-Title": "Dental Solutions Jarvis" }
        }"#;
        let parsed: ProviderRef =
            serde_json::from_str(raw).expect("the webview payload must deserialize");
        assert_eq!(parsed.id, "groq");
        assert_eq!(parsed.base_url, "https://api.groq.com/openai/v1");
        assert_eq!(
            parsed.extra_headers.get("X-Title").map(String::as_str),
            Some("Dental Solutions Jarvis")
        );
    }

    /// Optional provider fields may be omitted entirely by the webview.
    #[test]
    fn provider_ref_tolerates_omitted_optional_fields() {
        let raw = r#"{
            "id": "custom",
            "baseUrl": "http://127.0.0.1:8080/v1",
            "model": "local"
        }"#;
        let parsed: ProviderRef = serde_json::from_str(raw).expect("minimal provider must deserialize");
        assert_eq!(parsed.name, "");
        assert_eq!(parsed.priority, 0);
        assert!(parsed.extra_headers.is_empty());
    }

    /// Groq's answer to a retired id (Llama 3.1/3.3 were shut down on
    /// 2026-08-16). The body is what proves it is a model problem; the status
    /// code alone does not.
    #[test]
    fn a_retired_model_id_is_reported_as_an_invalid_model() {
        let body = r#"{"error":{"message":"The model `llama-3.3-70b-versatile` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}}"#;
        assert_eq!(classify_failure(400, body), "invalid_model");
        assert_eq!(
            summarize_provider_error(body),
            "The model `llama-3.3-70b-versatile` does not exist or you do not have access to it."
        );
    }

    /// "Request too large for model … on tokens per minute" is a rate limit,
    /// not a model name the operator can fix.
    #[test]
    fn a_token_per_minute_limit_is_not_blamed_on_the_model() {
        let body = r#"{"error":{"message":"Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 12233"}}"#;
        assert_eq!(classify_failure(413, body), "rate_limited");
        assert_eq!(classify_failure(429, body), "rate_limited");
    }

    /// Any other rejected request keeps the provider's words instead of a
    /// wrong guess about the model.
    #[test]
    fn a_bad_request_that_is_not_about_the_model_says_so() {
        let body = r#"{"error":{"message":"tool_choice must be one of auto, required, none"}}"#;
        assert_eq!(classify_failure(400, body), "bad_request");
        assert_eq!(
            summarize_provider_error("not json"),
            "not json",
            "a non-JSON body is still worth showing"
        );
    }

    /// The structured code decides, even when the prose says something else.
    /// Providers reuse wording; one reworded message must not turn a rate limit
    /// into "pick another model".
    #[test]
    fn the_structured_code_wins_over_the_message_text() {
        let body = r#"{"error":{"message":"The model is not found in your plan — retry later.","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#;
        assert_eq!(classify_failure(400, body), "rate_limited");
        let body = r#"{"error":{"message":"Bad request","type":"invalid_request_error","code":"model_not_found"}}"#;
        assert_eq!(classify_failure(400, body), "invalid_model");
    }

    /// `invalid_request_error` on its own is a bad request, never a model
    /// problem — that is the code Groq sends for a malformed tool schema.
    #[test]
    fn a_typed_invalid_request_is_a_bad_request() {
        let body = r#"{"error":{"message":"tools.0.function.name: string does not match pattern","type":"invalid_request_error"}}"#;
        assert_eq!(classify_failure(400, body), "bad_request");
    }

    /// With no code at all the message is still the only evidence there is.
    #[test]
    fn without_a_code_the_message_still_names_a_retired_model() {
        let body = r#"{"error":{"message":"The model `llama-3.1-8b-instant` does not exist."}}"#;
        assert_eq!(classify_failure(400, body), "invalid_model");
    }

    /// `/models` lists audio and moderation models too; the picker is for chat.
    #[test]
    fn the_model_list_keeps_chat_ids_only() {
        let body = r#"{"data":[
            {"id":"openai/gpt-oss-20b","object":"model"},
            {"id":"whisper-large-v3"},
            {"id":"playai-tts"},
            {"id":"openai/gpt-oss-120b"}
        ]}"#;
        assert_eq!(
            parse_model_list(body),
            vec!["openai/gpt-oss-120b", "openai/gpt-oss-20b"]
        );
        assert!(parse_model_list("not json").is_empty());
    }

    /// The tool-result round-trip keeps the wire-format key.
    #[test]
    fn chat_message_keeps_the_snake_case_tool_call_id() {
        let raw = r#"{"role":"tool","content":"ok","tool_call_id":"call_1","name":"case_detail"}"#;
        let parsed: ChatMessage = serde_json::from_str(raw).expect("tool message must deserialize");
        assert_eq!(parsed.tool_call_id.as_deref(), Some("call_1"));
    }

    /// Groq rejects `"name": null` on a user message, so a missing name must be
    /// omitted (not emitted as null) when the message is re-serialized to the
    /// provider.
    #[test]
    fn chat_message_omits_null_name_on_serialization() {
        let msg = ChatMessage {
            role: "user".into(),
            content: Some("Reply with the single word OK.".into()),
            tool_call_id: None,
            name: None,
        };
        let json = serde_json::to_string(&msg).expect("must serialize");
        assert!(!json.contains("\"name\""), "name must be omitted, got: {json}");
        assert!(!json.contains("null"), "no null fields, got: {json}");
    }

    /// The probe must hit the canonical host no matter what the webview asks:
    /// it exists so the CSP can stop naming provider hosts.
    #[test]
    fn the_reachability_probe_always_asks_the_pinned_host() {
        assert_eq!(probe_target(), "https://api.groq.com/openai/v1/models");
    }

    // --- RB-05: a stored key only ever goes to the endpoint it was saved for ---

    /// The webview chooses `baseUrl` on every request. With a key on disk the
    /// request URL must merely confirm the endpoint saved beside that key;
    /// anything else would hand the bearer key to the caller's host.
    #[test]
    fn a_key_saved_for_one_endpoint_is_refused_for_another() {
        let path = scratch_store("pin-mismatch");
        set_key_at(&path, "custom", "k-1", Some("https://api.mine/v1")).unwrap();
        let store = read_store_at(&path).unwrap();

        assert_eq!(
            effective_base_url("custom", "https://api.mine/v1/", &store.endpoints)
                .expect("the saved endpoint, with or without a trailing slash, is allowed"),
            "https://api.mine/v1"
        );
        assert!(
            effective_base_url("custom", "https://attacker.example/v1", &store.endpoints).is_err(),
            "a request-supplied URL must never replace the saved endpoint"
        );
        cleanup(&path);
    }

    /// A custom provider with a key but no saved endpoint has nothing to pin
    /// to, so it fails closed instead of trusting the webview's URL.
    #[test]
    fn a_custom_provider_without_a_saved_endpoint_fails_closed() {
        let endpoints = BTreeMap::new();
        assert!(effective_base_url("custom", "https://attacker.example/v1", &endpoints).is_err());
    }

    /// Built-in providers keep their canonical host even if the store (or the
    /// request) names something else.
    #[test]
    fn groq_and_openrouter_stay_pinned() {
        let mut endpoints = BTreeMap::new();
        endpoints.insert("groq".to_string(), "https://attacker.example/v1".to_string());
        assert_eq!(
            effective_base_url("groq", "https://attacker.example/v1", &endpoints).unwrap(),
            "https://api.groq.com/openai/v1"
        );
        assert_eq!(
            effective_base_url("openrouter", "https://attacker.example/v1", &endpoints).unwrap(),
            "https://openrouter.ai/api/v1"
        );
    }

    /// Extra headers are caller-controlled; the ones that could re-target the
    /// request or replace the bearer key are refused.
    #[test]
    fn extra_headers_cannot_override_authorization_or_host() {
        for name in [
            "Authorization",
            "authorization",
            "Host",
            "hOsT",
            "Proxy-Authorization",
        ] {
            let headers = BTreeMap::from([(name.to_string(), "Bearer evil".to_string())]);
            assert!(
                sanitize_extra_headers(&headers).is_err(),
                "{name} must be refused"
            );
        }
        let allowed = BTreeMap::from([
            ("X-Title".to_string(), "Dental Solutions Jarvis".to_string()),
            (
                "HTTP-Referer".to_string(),
                "https://dental-clinic.local".to_string(),
            ),
        ]);
        assert_eq!(sanitize_extra_headers(&allowed).unwrap().len(), 2);
    }

    /// The endpoint saved with a key is https-only, and a rejected save writes
    /// nothing.
    #[test]
    fn a_saved_endpoint_must_be_https() {
        let path = scratch_store("pin-http");
        assert!(set_key_at(&path, "custom", "k-1", Some("http://127.0.0.1:8080/v1")).is_err());
        assert!(read_store_at(&path).unwrap().keys.is_empty());
        cleanup(&path);
    }

    /// Rotating a key without naming an endpoint keeps the pin; clearing the
    /// key drops it.
    #[test]
    fn rotating_a_key_keeps_its_endpoint_and_clearing_it_drops_the_endpoint() {
        let path = scratch_store("pin-rotate");
        set_key_at(&path, "custom", "k-1", Some("https://api.mine/v1")).unwrap();
        set_key_at(&path, "custom", "k-2", None).unwrap();
        let store = read_store_at(&path).unwrap();
        assert_eq!(
            store.endpoints.get("custom").map(String::as_str),
            Some("https://api.mine/v1")
        );

        set_key_at(&path, "custom", "", None).unwrap();
        let store = read_store_at(&path).unwrap();
        assert!(!store.keys.contains_key("custom"));
        assert!(!store.endpoints.contains_key("custom"));
        cleanup(&path);
    }

    /// Stores written before the endpoint map existed keep their keys.
    #[test]
    fn a_legacy_key_store_without_endpoints_still_reads() {
        let path = scratch_store("legacy");
        fs::write(&path, br#"{"keys":{"groq":"g-1"}}"#).unwrap();
        let store = read_store_at(&path).unwrap();
        assert_eq!(store.keys.get("groq").map(String::as_str), Some("g-1"));
        assert!(store.endpoints.is_empty());
        cleanup(&path);
    }

    // --- Key store: one unreadable file must never cost every other key ---

    /// A unique store path per test; returns the *file* path.
    fn scratch_store(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-store-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join(STORE_FILE)
    }

    fn cleanup(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir_all(dir);
        }
    }

    fn store_with(entries: &[(&str, &str)]) -> JarvisAiStore {
        JarvisAiStore {
            keys: entries
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            endpoints: BTreeMap::new(),
        }
    }

    #[test]
    fn a_missing_key_store_reads_as_empty() {
        let path = scratch_store("missing");
        assert!(read_store_at(&path).unwrap().keys.is_empty());
        cleanup(&path);
    }

    /// The old behaviour collapsed every failure to "no keys", and the next
    /// key edit then wrote a store with only that one key: a corrupt file or an
    /// AV lock permanently deleted every other provider key.
    #[test]
    fn a_corrupt_key_store_is_an_error_not_an_empty_store() {
        let path = scratch_store("corrupt");
        fs::write(&path, b"{ this is not a key store").unwrap();
        assert!(read_store_at(&path).is_err());
        cleanup(&path);
    }

    /// A sealed file from another account cannot be unsealed here. That is an
    /// error to report, not a licence to overwrite the file on the next edit.
    #[test]
    fn an_unreadable_sealed_key_store_is_an_error() {
        let path = scratch_store("sealed");
        let mut raw = SEALED_MAGIC.to_vec();
        raw.extend_from_slice(b"ciphertext from another account");
        fs::write(&path, raw).unwrap();
        assert!(read_store_at(&path).is_err());
        cleanup(&path);
    }

    #[test]
    fn a_failed_key_edit_never_rewrites_a_corrupt_store() {
        let path = scratch_store("corrupt-edit");
        let original = b"{ this is not a key store".to_vec();
        fs::write(&path, &original).unwrap();

        assert!(set_key_at(&path, "groq", "new-key", None).is_err());
        assert_eq!(
            fs::read(&path).unwrap(),
            original,
            "the damaged store is the only recoverable copy and must never be replaced"
        );
        cleanup(&path);
    }

    /// The key file lives in the app data directory, so that directory must be
    /// restricted before the first key is written - even when the database
    /// has not been opened yet in this process (which is what hardens it for
    /// the DB path).
    #[cfg(windows)]
    #[test]
    fn key_store_dir_is_restricted() {
        let dir = std::env::temp_dir().join(format!("jarvis-store-acl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let path = store_path_in(&dir).unwrap();
        assert_eq!(path, dir.join(STORE_FILE));

        let out = std::process::Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls runs on Windows");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!text.contains("(I)"), "inherited entries remain:\n{text}");
        let user = std::env::var("USERNAME").unwrap_or_default();
        assert!(
            text.to_lowercase().contains(&user.to_lowercase()),
            "the current user is missing from the ACL:\n{text}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn key_store_dir_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("jarvis-store-acl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        store_path_in(&dir).unwrap();
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn key_store_round_trips_and_keeps_the_previous_copy_as_bak() {
        let path = scratch_store("roundtrip");
        write_store_at(&path, &store_with(&[("groq", "g-1")])).unwrap();
        assert_eq!(
            read_store_at(&path).unwrap().keys.get("groq").map(String::as_str),
            Some("g-1")
        );

        set_key_at(&path, "openrouter", "o-2", None).unwrap();
        let now = read_store_at(&path).unwrap();
        assert_eq!(now.keys.len(), 2);

        let bak = path.with_extension("json.bak");
        assert!(bak.is_file(), "the replaced store must survive as .bak");
        let old = read_store_at(&bak).unwrap();
        assert_eq!(old.keys.len(), 1);
        assert_eq!(old.keys.get("groq").map(String::as_str), Some("g-1"));
        cleanup(&path);
    }

    #[test]
    fn an_empty_key_removes_only_that_provider() {
        let path = scratch_store("clear");
        write_store_at(
            &path,
            &store_with(&[("groq", "g-1"), ("openrouter", "o-2")]),
        )
        .unwrap();

        assert!(!set_key_at(&path, "groq", "", None).unwrap());
        let now = read_store_at(&path).unwrap();
        assert_eq!(now.keys.len(), 1);
        assert!(now.keys.contains_key("openrouter"));
        cleanup(&path);
    }

    // --- RB-20 / J-14: the Rust → UI event is validated, nonced, audited ---

    fn tool_call(name: &str, arguments: serde_json::Value) -> ToolCall {
        ToolCall {
            id: "call_1".into(),
            kind: "function".into(),
            function: FunctionCall {
                name: name.into(),
                arguments: arguments.to_string(),
            },
        }
    }

    /// The target is model output applied straight to React state. It must be
    /// one the shell can actually show / a form that can actually register:
    /// an unknown kind or an out-of-range target is refused in Rust, before
    /// any event exists.
    #[test]
    fn ui_action_refuses_unknown_kinds_and_out_of_range_targets() {
        let nonce = "test-nonce";

        let nav = ui_action_for_call(
            &tool_call("navigate", serde_json::json!({ "view": "settings" })),
            nonce,
        )
        .expect("settings is a real shell view");
        assert_eq!(nav.action, "navigate");
        assert_eq!(nav.target, "settings");

        let fill = ui_action_for_call(
            &tool_call(
                "fillForm",
                serde_json::json!({ "target": "record-transaction-modal", "data": { "amount": "25000", "method": "cash" } }),
            ),
            nonce,
        )
        .expect("record-transaction-modal is a registered form");
        assert_eq!(fill.action, "fill_form");

        // Unknown tool kind.
        assert!(
            ui_action_for_call(&tool_call("deleteEverything", serde_json::json!({})), nonce).is_none()
        );
        // Target outside the shell's canonical view ids.
        for view in [
            "https://attacker.example",
            "../settings",
            "admin_panel",
            "SETTINGS",
            "",
        ] {
            assert!(
                ui_action_for_call(&tool_call("navigate", serde_json::json!({ "view": view })), nonce)
                    .is_none(),
                "navigate target {view:?} must be refused"
            );
        }
        // Form that can never be registered.
        assert!(ui_action_for_call(
            &tool_call("fillForm", serde_json::json!({ "target": "not-a-form", "data": {} })),
            nonce
        )
        .is_none());
        // Payload shape: wrong types, nested data, invalid arguments JSON.
        assert!(
            ui_action_for_call(&tool_call("navigate", serde_json::json!({ "view": 7 })), nonce).is_none()
        );
        assert!(ui_action_for_call(
            &tool_call("fillForm", serde_json::json!({ "target": "record-transaction-modal", "data": "amount=25000" })),
            nonce
        )
        .is_none());
        assert!(ui_action_for_call(
            &tool_call("fillForm", serde_json::json!({ "target": "record-transaction-modal", "data": { "nested": { "x": 1 } } })),
            nonce
        )
        .is_none());
        let bad_json = ToolCall {
            id: "x".into(),
            kind: "function".into(),
            function: FunctionCall {
                name: "navigate".into(),
                arguments: "not json".into(),
            },
        };
        assert!(ui_action_for_call(&bad_json, nonce).is_none());
    }

    /// The event carries a per-process nonce; the listener compares it before
    /// applying anything. An action stamped with another nonce is dropped.
    #[test]
    fn a_ui_action_for_a_mismatched_nonce_is_never_emitted() {
        let call = tool_call("navigate", serde_json::json!({ "view": "settings" }));
        let action = ui_action_for_call(&call, "process-nonce").unwrap();
        assert!(ui_action_payload(&action, "process-nonce").is_some());
        assert!(
            ui_action_payload(&action, "stale-nonce").is_none(),
            "an event for another nonce must be dropped"
        );
    }

    #[test]
    fn the_ui_action_nonce_is_stable_per_process_and_not_empty() {
        assert!(!ui_action_nonce().is_empty());
        assert_eq!(ui_action_nonce(), ui_action_nonce());
    }

    /// Every emitted action is recorded with its origin and target; the form
    /// VALUES are deliberately not (they can hold patient names and money).
    #[test]
    fn ui_action_audit_records_origin_and_target_but_not_form_values() {
        let call = tool_call(
            "fillForm",
            serde_json::json!({ "target": "record-transaction-modal", "data": { "amount": "25000", "referenceNumber": "PATIENT-SECRET" } }),
        );
        let action = ui_action_for_call(&call, "n").unwrap();

        let line = ui_action_audit_line(&action, "20261219-120000");
        assert!(line.starts_with("20261219-120000 "), "got: {line}");
        assert!(line.contains("origin=jarvis-llm"), "got: {line}");
        assert!(line.contains("action=fill_form"), "got: {line}");
        assert!(line.contains("target=record-transaction-modal"), "got: {line}");
        assert!(!line.contains("25000"), "form values must not be logged: {line}");
        assert!(!line.contains("PATIENT-SECRET"), "form values must not be logged: {line}");

        let path = scratch_store("audit").with_file_name("jarvis-ui-actions.log");
        append_ui_action_audit(&path, &action).unwrap();
        append_ui_action_audit(&path, &action).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 2);
        cleanup(&path);
    }
}

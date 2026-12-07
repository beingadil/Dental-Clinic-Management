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
//! state, exactly as AGENTS.md describes.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Keys live beside the database in the OS app-data directory, never in the
/// webview's storage. The file holds `{ "keys": { "groq": "…" } }`.
const STORE_FILE: &str = "jarvis-ai.json";

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct JarvisAiStore {
    #[serde(default)]
    keys: BTreeMap<String, String>,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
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

fn read_store(app: &AppHandle) -> JarvisAiStore {
    let Ok(path) = store_path(app) else {
        return JarvisAiStore::default();
    };
    let Ok(raw) = fs::read(&path) else {
        return JarvisAiStore::default();
    };
    let body = if raw.starts_with(SEALED_MAGIC) {
        match unprotect(&raw[SEALED_MAGIC.len()..]) {
            Ok(plain) => plain,
            // Not readable for this user (copied file, other account): the
            // keys are gone, and the next write replaces the file.
            Err(_) => return JarvisAiStore::default(),
        }
    } else {
        raw // legacy plaintext JSON
    };
    serde_json::from_slice::<JarvisAiStore>(&body).unwrap_or_default()
}

fn write_store(app: &AppHandle, store: &JarvisAiStore) -> Result<(), String> {
    let path = store_path(app)?;
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    let sealed = protect(&body)?;
    let mut out = Vec::with_capacity(SEALED_MAGIC.len() + sealed.len());
    out.extend_from_slice(SEALED_MAGIC);
    out.extend_from_slice(&sealed);
    fs::write(&tmp, out).map_err(|e| format!("cannot write AI key file: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("cannot save AI key file: {e}"))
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
#[tauri::command]
pub fn jarvis_ai_set_key(app: AppHandle, provider_id: String, key: String) -> Result<bool, String> {
    let id = normalize_provider_id(&provider_id)?;
    let trimmed = key.trim();
    if trimmed.len() > 512 {
        return Err("API key is implausibly long".into());
    }
    let mut store = read_store(&app);
    if trimmed.is_empty() {
        store.keys.remove(&id);
    } else {
        store.keys.insert(id.clone(), trimmed.to_string());
    }
    write_store(&app, &store)?;
    Ok(!trimmed.is_empty())
}

#[tauri::command]
pub fn jarvis_ai_clear_key(app: AppHandle, provider_id: String) -> Result<(), String> {
    let id = normalize_provider_id(&provider_id)?;
    let mut store = read_store(&app);
    store.keys.remove(&id);
    write_store(&app, &store)
}

/// Which providers have a key. Presence only — values never leave Rust.
#[tauri::command]
pub fn jarvis_ai_keys_present(app: AppHandle) -> Result<Vec<String>, String> {
    Ok(read_store(&app).keys.keys().cloned().collect())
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

#[derive(Serialize, Clone)]
pub struct UiAction {
    action: String,
    target: String,
    data: serde_json::Value,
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
fn emit_ui_action(app: &AppHandle, call: &ToolCall) {
    let args: serde_json::Value =
        serde_json::from_str(&call.function.arguments).unwrap_or(serde_json::Value::Null);
    let payload = match call.function.name.as_str() {
        "navigate" => args
            .get("view")
            .and_then(|v| v.as_str())
            .map(|view| UiAction {
                action: "navigate".into(),
                target: view.to_string(),
                data: serde_json::Value::Null,
            }),
        "fillForm" => args.get("target").and_then(|v| v.as_str()).map(|target| UiAction {
            action: "fill_form".into(),
            target: target.to_string(),
            data: args.get("data").cloned().unwrap_or(serde_json::Value::Null),
        }),
        _ => None,
    };
    if let Some(payload) = payload {
        let _ = app.emit("jarvis-ui-action", payload);
    }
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
    let store = read_store(&app);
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
        let key = match store.keys.get(&provider.id.trim().to_ascii_lowercase()) {
            Some(k) => k.clone(),
            None => continue,
        };
        // Pinned in Rust: the webview supplies base_url, and the key rides on it.
        let base = match pinned_base_url(&provider.id.trim().to_ascii_lowercase(), &provider.base_url) {
            Ok(b) => b,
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
        for (name, value) in &provider.extra_headers {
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
/// The base URL a stored key may be sent to.
///
/// The URL arrives from the webview, so honouring it verbatim would let any
/// injected script post the saved key to its own server (`Authorization:
/// Bearer …`). Known providers are therefore pinned to their canonical host
/// here, in Rust, regardless of what the caller asked for. An unknown provider
/// is the operator's own custom endpoint - the key was typed for it - so it is
/// honoured, but https only.
fn pinned_base_url(id: &str, requested: &str) -> Result<String, String> {
    let canonical = match id {
        "groq" => Some("https://api.groq.com/openai/v1"),
        "openrouter" => Some("https://openrouter.ai/api/v1"),
        _ => None,
    };
    if let Some(url) = canonical {
        return Ok(url.to_string());
    }
    let requested = requested.trim().trim_end_matches('/');
    if !requested.starts_with("https://") || requested.len() > 512 {
        return Err("invalid base url".into());
    }
    Ok(requested.to_string())
}

#[tauri::command]
pub async fn jarvis_ai_list_models(
    app: AppHandle,
    provider_id: String,
    base_url: String,
    extra_headers: Option<BTreeMap<String, String>>,
) -> Result<ModelList, String> {
    let id = normalize_provider_id(&provider_id)?;
    let base = pinned_base_url(&id, &base_url)?;
    let store = read_store(&app);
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
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client
        .get(format!("{base}/models"))
        .header("Authorization", format!("Bearer {key}"));
    for (name, value) in extra_headers.unwrap_or_default() {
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
    let store = read_store(&app);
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
}

# Voice Assistant (RAG + voice shell) — design

Status: Phases 0–8 landed. Planner layer + voice CSV exports + print/notification/closeMonth tools wired.

## Offline behavior (what actually happens)

- The app itself is offline-first: the desktop build (Tauri 2 / WebView2) keeps working from local SQLite with no internet.
- The **assistant's intent routing is the LLM tool-calling loop** (`voiceAgent.runAgenticLoop`). There is no deterministic intent fallback: without a reachable AI provider the assistant cannot route a sentence to a tool. It answers with a natural fallback message (`voiceAssistant.buildFallback`) that names the provider state (rate limit, missing key, network).
- The deterministic tool registry (balances, statements, ledger, case reads …) is what the model calls; it is not a separate offline router.
- The orb is hidden while the reachability probe says the configured provider host is unreachable (`voiceGate.probeAssistantTransport`). The probe only trusts the pinned Groq host when Groq is the provider in use; with OpenRouter or a custom endpoint configured, a blocked Groq host does not hide the assistant, and a real network failure is reported by the chat path.

## Product posture

- Offline-first desktop (Tauri 2 / WebView2). Voice Assistant is OFF by default and must be enabled per user in Settings.
- Groq is an opt-in channel: never baked into the bundle with a key, never required for financial correctness. Clinical detail reaches a provider only behind the Super-Admin `voice_read_clinical_detail` opt-in (see below).
- The local engine (ledger, statement, account position) is the source of truth for every figure the assistant speaks.
- Irreversible/money-out actions (void, delete, paid-bulk, reopen, wipe, restore, module password) are never voice-issued without a gate: destructive actions need the typed token, never speech. Writes take an amber confirmation or the red typed-token gate, permissions are re-checked at execution, and every AI action is recorded in the audit trail (writes durably, reads in the live trail).

## Layers

1. Voice shell: push-to-talk (Ctrl+Shift+V + mic button), overlay states idle/listening/thinking/locked/error/done; mounted in App.tsx; `no-print`; respects LockScreen and ModuleAccessGate.
2. Speech in: browser `SpeechRecognition` feature-detected (Chrome/Edge); Groq Whisper through the Rust backend when a Groq key is stored and the operator presses the mic (or arms Always Listen). There is no native WinRT/Vosk path in this build.
3. Speech out: `speechSynthesis`, through `voiceRedaction`; clinical notes are never read aloud by default.
4. Clarification: the model asks instead of guessing. `ask_user` returns 2–4 complete options (clinic names, patients, cases) which the shell renders as pickable answers.
5. Intent router: LLM tool calling. A first call selects the app domains a sentence needs (`select_domain`), then only those tool schemas (plus the always-on core) are sent. A failed provider call falls back to sending every schema; a malformed router reply is read as no domains, which narrows the turn to the core tools.
6. RAG: tracked-corpus FTS4 index with JS-side BM25 (`scripts/build-rag-index.mjs`), chunked by heading/symbol, schema `{path, module, type, symbol, heading_path, content, sha, source, token_count}`, BM25 + filters, citations `path:symbol`.
7. Deterministic tool layer: one declarative registry (`voiceRegistry.ts`) for reads and writes; every tool is wrapped by the module-lock/view-permission access guard and sanitizes record text as untrusted data.
8. Narration: the LLM narrates from retrieved context + deterministic tool output; it refuses invented numbers and never does its own arithmetic.

## Security/privacy invariants

- Money answers are fetched, never invented.
- No patient name, teeth, shade, procedure, notes or photos in the prompt by default; the Super-Admin-only `voice_read_clinical_detail` opt-in is the only way they enter a tool answer or the clinic-context snapshot.
- Every AI action is recorded in the live Jarvis Audit trail; write actions (proposed, confirmed, failed) also get a durable `audit_events` row named `JARVIS_<RISK>_<PROPOSED|CONFIRMED|FAILED>` with `trace=<id>` in its notes, and the live trail carries the same id from proposal to applied write. Read and export invocations are in the live trail only. There is no separate `source=voice` column.
- Typed-phrase dialogs are never satisfied by voice: the destructive token is accepted only from the token box or its Confirm button, never from speech.
- Locked modules are never read aloud.

## Settings (additive `voice_*` keys; no migration)

`voice_enabled`, `voice_locale`, `voice_tts_voice_uri`, `voice_tts_rate`, `voice_read_clinical_detail`, `voice_always_listen`. Groq key is NOT stored in preferences JSON; it lives in the backend key file (`jarvis-ai.json` in the app-data directory) — never in bundle, never in git. Consent for cloud transcription is the explicit mic press or the Always Listen toggle; there is no separate consent flag.

## Natural voice

- System-voice picker (`voice_tts_voice_uri`) populated from `speechSynthesis.getVoices()`; default = OS voice.
- Locale + speech rate tunable (`voice_locale`, `voice_tts_rate`, 0.5–2.0).
- Utterances always pass through `voiceRedaction.ts` first.

## Local memory ("learns from us")

- Every answer pair is redacted and stored locally (`ds.voice.memory`, capped at 100 entries).
- Memory is never sent to a provider: the planner prompt (`voiceSession.sessionPrompt`) carries only the recent exchanges and active references of this session, not the memory store.
- Clearable from Settings → Application Defaults → Voice Assistant → Local memory.

## Test matrix

- Mocked router/redaction/registry/audit/RBAC tests in CI (no network).
- `tests/voice/live.groq.test.ts` runs only when `GROQ_API_KEY` is set; skipped otherwise; covers "Mir Dental balance" ambiguity, statement resolution and the no-PII check.
- On-device desktop: mic path verified on clean Windows before release.

## Build order

0 Foundations (this doc, audit-wipe fix) → 1 voice shell + speechSynthesis → 2 RAG indexer + FTS API → 3 business tool layer → 4 Groq router → 5 clarification via model questions → 6 speech-in paths → 7 payments/advance write path → 8 hardening + release.

/**
 * Settings → Jarvis AI — the assistant's voice controls, then its provider keys.
 *
 * Two jobs, in this order: what Jarvis is on this device (microphone, always-on
 * listening, how it speaks), then which model answers it.
 *
 * The voice block is the one that used to sit on Application Defaults. Removing
 * the Groq key inputs from that tab in 2.37.0 took the whole Jarvis section with
 * them — including the only control for `voice_enabled`, which is what mounts the
 * floating orb. With no way to switch it on, the mic was unreachable. Voice is
 * not an application default and it is not a provider key, but it does belong
 * with the assistant, so it lives here, above the keys that make it work.
 *
 * Keys are stored by the desktop backend (`src-tauri/src/jarvis_ai.rs`), never
 * in the page or the bundle — the page only ever learns *whether* a key exists.
 * Every field saves immediately; the voice assistant picks the highest-priority
 * enabled provider that has a key and fails over on 429/5xx automatically.
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  Bot, Check, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, Mic, MicOff, PlugZap,
  RotateCcw, ShieldCheck, Sparkles, TriangleAlert, X, Zap,
} from 'lucide-react';
import { GlassSelect, StatusChip } from '../common/ui';
import { useAppAuth, useAppActions, useAppSettings } from '../../context/AppContext';
import {
  getProviders, setProviderKey, setProviderEnabled, setProviderModel,
  setProviderBaseUrl, testProvider, getLastErrorDetail, resetLastError,
  providerModelOptions, refreshProviderModels,
  type AiProviderId, type AiChatResult,
} from '../../services/voiceAiRouter';
import { hasJarvisKey, loadJarvisKeyPresence, subscribeJarvisAi } from '../../services/jarvisAi';
import { canManageSystem, deniedTooltip } from '../../services/permissions';
import {
  listApprovals, requestConfirmation, useApprovalsVersion, type QueuedApproval,
} from '../../services/voiceApprovals';
import { inverseOf, lastAppliedWrite, useUndoVersion } from '../../services/voiceUndo';

const META: Record<AiProviderId, { tagline: string; hint: string; accent: string }> = {
  groq: {
    tagline: 'Fastest tool-calling — recommended primary',
    hint: 'Free tier is rate-limited (≈8,000 tokens/min). Add OpenRouter below as a fallback. The model list is read from Groq with your saved key — press Refresh after an update, because ids are retired every few months.',
    accent: 'from-orange-500/10 to-amber-500/5 border-orange-200',
  },
  openrouter: {
    tagline: 'Free + paid models, automatic failover',
    hint: 'Create a key at openrouter.ai/keys. Free models end with “:free”.',
    accent: 'from-indigo-500/10 to-violet-500/5 border-indigo-200',
  },
  custom: {
    tagline: 'Any OpenAI-compatible endpoint',
    hint: 'Local Ollama, LM Studio, Azure OpenAI or your own gateway.',
    accent: 'from-slate-500/10 to-slate-400/5 border-slate-200',
  },
};

const ERROR_TEXT: Record<NonNullable<AiChatResult['error']>, string> = {
  rate_limited: 'Rate limited — try again in a minute or enable another provider.',
  invalid_key: 'Key rejected or missing — check the key and try again.',
  network_error: 'Could not reach the provider — check the URL and connection.',
  insufficient_credit: 'Account out of credit — top it up or pick another provider.',
  invalid_model: 'This model is not available — pick another model name.',
  bad_request: 'The provider rejected this request — the message below says why.',
  server_error: 'The provider is having trouble — try again shortly.',
};

/** Languages the assistant reads back in. Locale drives word stress, not the key. */
const VOICE_LOCALES = [
  { value: 'en-PK', label: 'English — Pakistan (en-PK)' },
  { value: 'en-GB', label: 'English — United Kingdom (en-GB)' },
  { value: 'en-US', label: 'English — United States (en-US)' },
  { value: 'ur-PK', label: 'Urdu — Pakistan (ur-PK)' },
];

const SPEAK_RATES = [
  { value: '0.85', label: '0.85× — slower' },
  { value: '1', label: '1.00× — normal' },
  { value: '1.15', label: '1.15× — quicker' },
  { value: '1.3', label: '1.30× — fastest' },
];

/* ── the settings rhythm, borrowed so this tab reads like the others ─────── */

const Section: React.FC<{ title: string; hint?: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <section className="set-section">
    <header className="set-section-head">
      <h3 className="set-section-title">{title}</h3>
      {hint && <p className="set-section-hint">{hint}</p>}
    </header>
    <div className="set-section-body">{children}</div>
  </section>
);

const Setting: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <div className="set-field">
    <span className="set-label">{label}</span>
    {children}
    {hint && <p className="set-hint">{hint}</p>}
  </div>
);

/** One prerequisite for the always-on mic: says what is missing, not just "disabled". */
const Requirement: React.FC<{ ok: boolean; label: string; detail: string }> = ({ ok, label, detail }) => (
  <div className="flex items-start gap-2 text-[11px]">
    <span
      aria-hidden="true"
      className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
        ok ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-slate-200 bg-white text-slate-400'
      }`}
    >
      {ok ? <Check className="h-2.5 w-2.5" strokeWidth={3.5} /> : <X className="h-2.5 w-2.5" strokeWidth={3.5} />}
    </span>
    <span className="min-w-0">
      <strong className="text-ds-ink">{label}</strong>
      <span className="text-ds-muted"> — {detail}</span>
    </span>
  </div>
);

/**
 * Voice assistant + spoken replies.
 *
 * Both sections are one component because they share the same truth: whether a
 * Groq key exists (the cloud mic and every always-on capture go through Whisper)
 * and which voices this device actually offers. Splitting them would have meant
 * asking the backend for key presence twice and letting the two halves disagree.
 */
const VoiceSettings: React.FC = () => {
  const { user } = useAppAuth();
  const { userPreferences } = useAppSettings();
  const { updateUserPreferences } = useAppActions();
  const voiceOn = !!userPreferences?.voice_enabled;
  const alwaysListen = !!userPreferences?.voice_always_listen;
  const clinicalAloud = !!userPreferences?.voice_read_clinical_detail;

  /* The confirmation card lives in the voice shell, so the shell's memory —
     held proposals and the last reversible change — used to be reachable only by
     speaking. These two versions are the stores' change counters: the panel
     below lists them and hands one back to the card. */
  const approvalsVersion = useApprovalsVersion();
  const undoVersion = useUndoVersion();
  const approvals = useMemo(() => listApprovals(), [approvalsVersion]);
  const reversible = useMemo(() => {
    const last = lastAppliedWrite();
    if (!last) return null;
    const inverse = inverseOf(last.cmd, last.before);
    return inverse ? { at: last.at, summary: inverse.summary, pending: inverse.pending } : null;
  }, [undoVersion]);

  const putOnCard = (entry: QueuedApproval) => {
    requestConfirmation({ id: entry.id, summary: entry.summary, risk: entry.risk, cmd: entry.cmd });
  };
  const putUndoOnCard = () => {
    if (!reversible) return;
    requestConfirmation({
      id: `undo-${reversible.at}`,
      summary: `Undo: ${reversible.summary}`,
      risk: 'write',
      cmd: reversible.pending,
    });
  };

  /* Key presence comes from Rust; it can change on this very page (save/clear),
     so subscribe as well as ask once. */
  const [groqKey, setGroqKey] = useState(() => hasJarvisKey('groq'));
  useEffect(() => {
    let alive = true;
    const sync = () => { if (alive) setGroqKey(hasJarvisKey('groq')); };
    sync();
    void loadJarvisKeyPresence().then(sync);
    const stop = subscribeJarvisAi(sync);
    return () => { alive = false; stop(); };
  }, []);

  /* Installed system voices populate asynchronously on Windows. */
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const synth = window.speechSynthesis;
    const load = () => setVoices(synth.getVoices());
    load();
    synth.addEventListener?.('voiceschanged', load);
    return () => { synth.removeEventListener?.('voiceschanged', load); };
  }, []);

  /** The browser's own recogniser is absent in WebView2 — Whisper is the path. */
  const micSupported = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const cloudMic = groqKey && micSupported;
  const canAlwaysListen = voiceOn && cloudMic;

  const voiceOptions = useMemo(() => {
    const opts = [
      { value: '', label: 'Automatic — best match for the language' },
      ...voices.slice(0, 60).map((v) => ({ value: v.voiceURI, label: `${v.name} (${v.lang})` })),
    ];
    /* A voice saved on another machine is still a valid preference; name it
       rather than showing a bare identifier the operator cannot place. */
    const stored = userPreferences?.voice_tts_voice_uri;
    if (stored && !voices.some((v) => v.voiceURI === stored)) {
      opts.push({ value: stored, label: `${stored} — not installed on this device` });
    }
    return opts;
  }, [voices, userPreferences?.voice_tts_voice_uri]);

  return (
    <>
      <Section
        title="Voice assistant"
        hint="Adds the floating orb and lets you speak to Jarvis. Off until you switch it on."
      >
        <div className="set-grid">
          <Setting
            label="AI microphone"
            hint={
              voiceOn
                ? 'On — the orb sits in the bottom corner. Press Ctrl+Shift+V or tap it to talk.'
                : 'Off — no orb is shown and nothing listens. Ctrl+Shift+V stays inactive.'
            }
          >
            <button
              type="button"
              onClick={() => updateUserPreferences({ voice_enabled: !voiceOn })}
              aria-pressed={voiceOn}
              className={`set-btn ${voiceOn ? 'set-btn-ghost' : 'set-btn-primary'}`}
            >
              {voiceOn ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {voiceOn ? 'Turn off AI mic' : 'Turn on AI mic'}
            </button>
          </Setting>

          <Setting
            label="Always-on listening"
            hint={
              !voiceOn
                ? 'Turn the AI microphone on first.'
                : !cloudMic
                  ? 'Needs a Groq key (the microphone transcribes through Whisper).'
                  : alwaysListen
                    ? 'Armed — while the orb is open, just start speaking. It detects the pause and sends.'
                    : 'Speak without tapping the mic. Audio is detected, transcribed, then routed through the usual confirmation gates.'
            }
          >
            <button
              type="button"
              onClick={() => updateUserPreferences({ voice_always_listen: !alwaysListen })}
              aria-pressed={alwaysListen}
              disabled={!canAlwaysListen}
              className={`set-btn ${alwaysListen && canAlwaysListen ? 'set-btn-ghost' : 'set-btn-primary'} disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              <Mic className="w-4 h-4" />
              {alwaysListen ? 'Pause always-on' : 'Enable always-on'}
            </button>
          </Setting>
        </div>

        <div className="set-inset space-y-2">
          <Requirement
            ok={voiceOn}
            label="AI microphone"
            detail={voiceOn ? 'on, the orb is available' : 'off — nothing listens'}
          />
          <Requirement
            ok={groqKey}
            label="Groq key"
            detail={groqKey
              ? 'saved on this device; speech is transcribed by Whisper'
              : 'not saved — add it in the Groq card below to enable voice input'}
          />
          <Requirement
            ok={micSupported}
            label="Microphone access"
            detail={micSupported
              ? 'this build can open the device microphone'
              : 'not available in this environment — voice input stays off'}
          />
          <p className="pt-1 text-[10.5px] leading-relaxed text-ds-muted">
            Speech capture is cloud transcription: the recorded clip is sent to Groq and only the text comes back.
            Writes still pass the amber confirmation, and destructive actions still need the typed token — spoken
            “confirm” never commits them.
          </p>
        </div>
      </Section>

      <Section
        title="Held proposals & undo"
        hint="Expensive or destructive proposals you moved on from, and the last change Jarvis can put back."
      >
        <div className="set-inset space-y-3">
          {approvals.length === 0 ? (
            <p className="text-[11px] text-ds-muted">
              Nothing is waiting for approval. A proposal of PKR 50,000 or more, or a destructive one, is held here
              when you move on without confirming it.
            </p>
          ) : (
            <ul className="space-y-3">
              {approvals.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[11.5px] font-semibold text-ds-ink">{entry.summary}</p>
                    <p className="text-[10.5px] text-ds-muted">
                      {new Date(entry.at).toLocaleString()} · {entry.risk === 'destructive' ? 'destructive' : 'write'} · still needs your confirmation
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => putOnCard(entry)}
                    disabled={!voiceOn}
                    className="set-btn set-btn-ghost shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <CheckCircle2 className="w-4 h-4" /> Put back on card
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="border-t border-slate-200 pt-3">
            <p className="text-[11.5px] font-semibold text-ds-ink">Last reversible change</p>
            {reversible ? (
              <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
                <p className="min-w-0 text-[11px] text-ds-muted">{reversible.summary}</p>
                <button
                  type="button"
                  onClick={putUndoOnCard}
                  disabled={!voiceOn}
                  className="set-btn set-btn-ghost shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <RotateCcw className="w-4 h-4" /> Propose undo
                </button>
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-ds-muted">
                Nothing to undo yet. Status, priority, archive, one clinic field and the assigned doctor can be
                reversed; payments, invoices and deletes cannot.
              </p>
            )}
          </div>

          {!voiceOn && (
            <p className="text-[10.5px] font-semibold text-amber-700">
              Turn the AI microphone on to open the confirmation card these buttons put a proposal back on.
            </p>
          )}
        </div>
      </Section>

      <Section title="Spoken replies" hint="How Jarvis reads its answers back on this device.">
        <div className="set-grid">
          <Setting label="System voice" hint="Voices come from the operating system; the list differs per machine.">
            <GlassSelect
              value={userPreferences?.voice_tts_voice_uri || ''}
              onChange={(v) => updateUserPreferences({ voice_tts_voice_uri: v || undefined })}
              ariaLabel="System voice"
              className="w-full p-2.5 text-xs font-bold"
              options={voiceOptions}
            />
          </Setting>

          <Setting label="Language" hint="Shapes pronunciation. Does not change the language you speak in.">
            <GlassSelect
              value={userPreferences?.voice_locale || 'en-PK'}
              onChange={(v) => updateUserPreferences({ voice_locale: v })}
              ariaLabel="Voice language"
              className="w-full p-2.5 text-xs font-bold"
              options={VOICE_LOCALES}
            />
          </Setting>

          <Setting label="Speaking rate">
            <GlassSelect
              value={String(userPreferences?.voice_tts_rate ?? 1)}
              onChange={(v) => updateUserPreferences({ voice_tts_rate: Number(v) })}
              ariaLabel="Speaking rate"
              className="w-full p-2.5 text-xs font-bold"
              options={SPEAK_RATES}
            />
          </Setting>

          {user?.isSuperAdmin === true && (
            <Setting
              label="Read clinical detail aloud"
              hint="Off by default: tooth, shade and procedure names are skipped when Jarvis speaks, so the room does not hear a patient's treatment."
            >
              <GlassSelect
                value={clinicalAloud ? 'true' : 'false'}
                onChange={(v) => updateUserPreferences({ voice_read_clinical_detail: v === 'true' })}
                ariaLabel="Read clinical detail aloud"
                className="w-full p-2.5 text-xs font-bold"
                options={[
                  { value: 'false', label: 'Off — skip clinical detail' },
                  { value: 'true', label: 'On — read it aloud' },
                ]}
              />
            </Setting>
          )}
        </div>
      </Section>
    </>
  );
};

export const JarvisAiTab: React.FC = () => {
  const { user } = useAppAuth();
  /* Provider keys and the endpoint are machine-wide, not preferences:
     `ai:configure` is Super Admin only. This is defence in depth - the
     Settings tab is hidden without it - but a direct mount must stay inert. */
  const mayConfigure = canManageSystem(user, 'ai:configure');
  const [providers, setProviders] = useState(() => getProviders());
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState<AiProviderId | null>(null);
  /* Model ids the provider itself reported for the saved key. Session-only on
     purpose: a cached list is exactly how a retired id survives a restart in a
     dropdown that calls it supported. */
  const [modelLists, setModelLists] = useState<Partial<Record<AiProviderId, string[]>>>({});
  const [modelNotes, setModelNotes] = useState<Partial<Record<AiProviderId, { ok: boolean; text: string }>>>({});
  const [refreshing, setRefreshing] = useState<AiProviderId | null>(null);
  const [results, setResults] = useState<Partial<Record<AiProviderId, { ok: boolean; error: AiChatResult['error'] }>>>({});
  /* Why the last save for a provider was refused (e.g. a non-https Base URL),
     so the operator is told instead of the key silently not saving. */
  const [keyErrors, setKeyErrors] = useState<Partial<Record<AiProviderId, string>>>({});

  const active = useMemo(
    () => providers.filter((p) => p.enabled && p.hasKey).sort((a, b) => a.priority - b.priority),
    [providers],
  );

  const refresh = () => setProviders(getProviders());

  /* Presence comes from the desktop backend (or the dev bridge); ask once on
     mount, then fill each picker from the provider itself. The list an operator
     chooses from has to be the list this key can call, not a shortlist baked in
     at build time — Groq retires ids every few months, and a stale entry fails
     every turn. A stored id the provider no longer lists is replaced on the way
     through, so the field cannot keep pointing at a model that answers 400. */
  useEffect(() => {
    let alive = true;
    void loadJarvisKeyPresence().then(async () => {
      if (!alive) return;
      setProviders(getProviders());
      for (const p of getProviders().filter((x) => x.hasKey)) {
        const found = await refreshProviderModels(p.id);
        if (!alive) return;
        if (found.models.length) setModelLists((m) => ({ ...m, [p.id]: found.models }));
      }
      /* A swap made while reading the lists has to reach the fields. */
      if (alive) setProviders(getProviders());
    });
    return () => { alive = false; };
  }, []);

  const refreshModels = async (id: AiProviderId) => {
    setRefreshing(id);
    const found = await refreshProviderModels(id);
    if (found.models.length) setModelLists((m) => ({ ...m, [id]: found.models }));
    if (found.swapped) refresh();
    const swapNote = found.swapped
      ? ` “${found.swapped.from}” is retired — switched to “${found.swapped.to}”.`
      : '';
    setModelNotes((n) => ({
      ...n,
      [id]: found.ok
        ? { ok: true, text: `${found.models.length} models this key can use.${swapNote}` }
        : {
          ok: false,
          text: found.error
            ? `${ERROR_TEXT[found.error]}${found.detail ? ` ${found.detail}` : ''}`
            : 'The provider returned no chat models for this key.',
        },
    }));
    setRefreshing(null);
  };

  const saveKey = async (id: AiProviderId) => {
    if (!mayConfigure) return;
    const key = (drafts[id] ?? '').trim();
    try {
      await setProviderKey(id, key);
      setDrafts((d) => ({ ...d, [id]: '' }));
      setKeyErrors((e) => ({ ...e, [id]: undefined }));
      refresh();
    } catch (err) {
      setKeyErrors((e) => ({ ...e, [id]: err instanceof Error ? err.message : String(err) }));
    }
  };

  const clearKey = async (id: AiProviderId) => {
    if (!mayConfigure) return;
    await setProviderKey(id, '');
    refresh();
  };

  const runTest = async (id: AiProviderId) => {
    setTesting(id);
    resetLastError();
    setResults((r) => ({ ...r, [id]: undefined }));
    const result = await testProvider(id);
    setResults((r) => ({ ...r, [id]: result }));
    setTesting(null);
  };

  return (
    <div className="space-y-6">
      {/* Voice first: it is what the operator came here to switch on. */}
      <section className="ms-panel p-6">
        <header className="set-tab-head">
          <span className="set-tab-icon">
            <Bot className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h2 className="set-tab-title">Jarvis AI</h2>
            <p className="set-tab-sub">
              The voice assistant and the models that answer it. Voice settings apply to this device; provider
              keys are held by the desktop app and never enter the page.
            </p>
          </div>
        </header>

        <div className="set-stack">
          <VoiceSettings />
        </div>
      </section>

      {/* Providers */}
      <section className="ms-panel p-6">
        <header className="set-tab-head flex-col md:flex-row md:items-start justify-between">
          <div className="min-w-0">
            <h2 className="set-tab-title flex items-center gap-2 flex-wrap">
              Providers
              <span className="text-[10px] font-bold uppercase tracking-widest text-indigo-600 bg-indigo-50 border border-indigo-100 rounded-full px-2 py-0.5">
                Tool calling
              </span>
            </h2>
            <p className="set-tab-sub max-w-xl">
              Tried in priority order. A rate limit or server error moves to the next enabled provider inside the
              same request, so one free tier running dry never stops the assistant.
            </p>
          </div>
          <div className="shrink-0">
            {active.length ? (
              <StatusChip tone="settled" dot>
                {active.length} active · {active.map((p) => p.name).join(' → ')}
              </StatusChip>
            ) : (
              <StatusChip tone="due" dot>No provider configured</StatusChip>
            )}
          </div>
        </header>

        {!mayConfigure && (
          <div
            role="status"
            className="mt-4 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] font-semibold text-amber-800"
          >
            <ShieldCheck className="w-4 h-4 shrink-0" />
            <span>Only a Super Admin can change AI provider keys or endpoints. The current configuration is shown read-only.</span>
          </div>
        )}

        <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-[11px]">
          <div className="set-inset flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="text-slate-600"><strong className="text-slate-900">Keys stay on this device.</strong> Held by the desktop backend and used only for the provider call — never placed in the page or bundled.</span>
          </div>
          <div className="set-inset flex items-start gap-2">
            <PlugZap className="w-4 h-4 text-indigo-600 shrink-0" />
            <span className="text-slate-600"><strong className="text-slate-900">Priority failover.</strong> 429/5xx moves to the next enabled provider in one request.</span>
          </div>
          <div className="set-inset flex items-start gap-2">
            <Sparkles className="w-4 h-4 text-violet-600 shrink-0" />
            <span className="text-slate-600"><strong className="text-slate-900">No phrase lists.</strong> Intent comes from the model’s tool calls, not keyword matching.</span>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4">
          {providers.map((p) => {
            const meta = META[p.id];
            const configured = p.hasKey;
            const result = results[p.id];
            /* The provider's list, with the saved id kept selectable even if it
               is no longer offered — a blank trigger would hide which id is
               actually in use. */
            const listed = modelLists[p.id]?.length ? modelLists[p.id]! : providerModelOptions(p.id);
            const modelOptions = (p.model && !listed.includes(p.model) ? [...listed, p.model] : listed).map((m) => ({
              value: m,
              label: listed.includes(m) ? m : `${m} — not in the provider’s list`,
            }));
            return (
              <section key={p.id} className={`bg-white rounded-2xl border shadow-2xs overflow-hidden ${p.enabled && configured ? 'border-emerald-200' : 'border-slate-200'}`}>
                <div className={`bg-gradient-to-r ${meta.accent} px-5 py-4 border-b border-inherit`}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${p.enabled && configured ? 'bg-emerald-500' : configured ? 'bg-amber-400' : 'bg-slate-300'}`} />
                      <div className="min-w-0">
                        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                          {p.name}
                          <span className="text-[10px] font-bold uppercase tracking-widest text-slate-500 bg-white/70 border border-slate-200 rounded-full px-2 py-0.5">
                            priority {p.priority}
                          </span>
                        </h3>
                        <p className="text-[11px] text-slate-600 truncate">{meta.tagline}</p>
                      </div>
                    </div>
                    <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={p.enabled}
                        onChange={(e) => { if (!mayConfigure) return; setProviderEnabled(p.id, e.target.checked); refresh(); }}
                        disabled={!mayConfigure}
                        title={!mayConfigure ? deniedTooltip : undefined}
                        className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      Enabled
                    </label>
                  </div>
                </div>

                <div className="p-5 space-y-4">
                  {/* API key */}
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-widest text-slate-500 mb-1.5" htmlFor={`key-${p.id}`}>
                      API key
                    </label>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <div className="relative flex-1">
                        <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          id={`key-${p.id}`}
                          type={reveal[p.id] ? 'text' : 'password'}
                          value={drafts[p.id] ?? ''}
                          onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                          placeholder={configured ? 'A key is saved on this device — enter a new one to replace it' : 'Paste the provider API key'}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={!mayConfigure}
                          title={!mayConfigure ? deniedTooltip : undefined}
                          className="w-full h-10 pl-9 pr-10 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed"
                        />
                        <button
                          type="button"
                          onClick={() => setReveal((r) => ({ ...r, [p.id]: !r[p.id] }))}
                          aria-label={reveal[p.id] ? 'Hide key' : 'Show key'}
                          disabled={!mayConfigure}
                          title={!mayConfigure ? deniedTooltip : undefined}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {reveal[p.id] ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => void saveKey(p.id)}
                        disabled={!mayConfigure || !(drafts[p.id] ?? '').trim()}
                        title={!mayConfigure ? deniedTooltip : undefined}
                        className="h-10 px-4 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center justify-center gap-1.5"
                      >
                        <CheckCircle2 className="w-4 h-4" /> Save key
                      </button>
                      {configured && (
                        <button
                          type="button"
                          onClick={() => void clearKey(p.id)}
                          disabled={!mayConfigure}
                          title={!mayConfigure ? deniedTooltip : undefined}
                          className="h-10 px-3 rounded-xl border border-slate-300 text-slate-600 text-xs font-semibold hover:bg-slate-50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    {keyErrors[p.id] && (
                      <p role="alert" className="mt-1.5 text-[10.5px] font-semibold text-red-700">
                        {keyErrors[p.id]}
                      </p>
                    )}
                  </div>

                  {/* Model + base URL */}
                  <div className={`grid grid-cols-1 ${p.id === 'custom' ? 'sm:grid-cols-2' : ''} gap-4`}>
                    <div>
                      <label className="block text-[11px] font-bold uppercase tracking-widest text-slate-500 mb-1.5" htmlFor={`model-${p.id}`}>
                        Model
                      </label>
                      <div className="flex items-center gap-2">
                        {p.id === 'custom' ? (
                          <input
                            id={`model-${p.id}`}
                            type="text"
                            value={p.model}
                            onChange={(e) => { setProviderModel(p.id, e.target.value); refresh(); }}
                            placeholder="model id"
                            spellCheck={false}
                            className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs font-mono text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400"
                          />
                        ) : (
                          <GlassSelect
                            value={p.model}
                            onChange={(v) => { setProviderModel(p.id, v); refresh(); }}
                            ariaLabel={`${p.name} model`}
                            triggerId={`model-${p.id}`}
                            className="min-w-0 flex-1 h-10 px-3 text-xs font-bold"
                            options={modelOptions}
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => void refreshModels(p.id)}
                          disabled={!configured || refreshing === p.id}
                          title="Ask the provider which models this key can use"
                          className="h-10 px-3 rounded-xl border border-slate-300 text-slate-600 text-xs font-semibold hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                        >
                          {refreshing === p.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                          Refresh
                        </button>
                      </div>
                      <p className={`mt-1.5 text-[10.5px] ${modelNotes[p.id]?.ok === false ? 'text-amber-700 font-semibold' : 'text-slate-500'}`}>
                        {modelNotes[p.id]?.text ?? (configured
                          ? 'Read from the provider — Refresh asks it which models this key can use.'
                          : 'Save a key and Refresh to load the models it can use.')}
                      </p>
                    </div>
                    {p.id === 'custom' && (
                      <div>
                        <label className="block text-[11px] font-bold uppercase tracking-widest text-slate-500 mb-1.5" htmlFor={`url-${p.id}`}>
                          Base URL
                        </label>
                        <input
                          id={`url-${p.id}`}
                          type="url"
                          value={p.baseUrl}
                          onChange={(e) => { if (!mayConfigure) return; setProviderBaseUrl(p.id, e.target.value); refresh(); }}
                          placeholder="https://host/v1"
                          spellCheck={false}
                          disabled={!mayConfigure}
                          title={!mayConfigure ? deniedTooltip : undefined}
                          className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs font-mono text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed"
                        />
                      </div>
                    )}
                  </div>

                  {/* Hint + test */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                    <p className="text-[11px] text-slate-500 max-w-xl">{meta.hint}</p>
                    <button
                      type="button"
                      onClick={() => void runTest(p.id)}
                      disabled={!configured || testing === p.id}
                      className="h-9 px-3.5 rounded-xl border border-slate-300 text-slate-700 text-xs font-bold hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                    >
                      {testing === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <PlugZap className="w-4 h-4" />}
                      {testing === p.id ? 'Testing…' : 'Test connection'}
                    </button>
                  </div>

                  {result && (
                    <div className={`flex items-start gap-2 rounded-xl border p-3 text-[11px] font-semibold ${
                      result.ok
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-red-200 bg-red-50 text-red-800'
                    }`}>
                      {result.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <TriangleAlert className="w-4 h-4 shrink-0" />}
                      <span className="min-w-0">
                        {result.ok ? 'Connected — the model answered.' : ERROR_TEXT[result.error ?? 'network_error']}
                        {!result.ok && getLastErrorDetail() && (
                          <span className="mt-1 block font-normal opacity-80">{getLastErrorDetail()}</span>
                        )}
                      </span>
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </section>

      <p className="flex items-start gap-2 text-[11px] text-slate-500">
        <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>
          Without a provider key Jarvis still answers navigation and balance questions offline, but writes, spoken
          input and free-form phrasing need a model. Every AI action it performs is recorded under Settings → Jarvis
          Audit.
        </span>
      </p>
    </div>
  );
};

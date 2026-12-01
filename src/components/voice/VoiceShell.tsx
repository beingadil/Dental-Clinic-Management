import React, { useEffect, useMemo, useRef, useState } from 'react';
import { VoiceOrb, type VoiceOrbState } from './VoiceOrb';
import { VoiceStudio, type VoiceTurn } from './VoiceStudio';
import { VOICE_TOOLS, type VoiceToolContext } from '../../services/voiceRegistry';
import { newTraceId } from '../../services/voiceSession';
import { listMemories, clearMemories } from '../../services/voiceMemory';
import { X, SendHorizonal, AudioLines, CheckCircle2, Maximize2, Mic } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { moduleForView, isViewProtected, isModuleUnlocked } from '../../services/moduleSecurity';
import { speak, cancelSpeech } from '../../services/voiceUtterance';
import { askAssistant } from '../../services/voiceAssistant';
import { probeGroq } from '../../services/voiceGate';
import { can, canPost } from '../../services/permissions';
import { savePrintSettings, saveDocumentSections, setStatementBankExcluded, setInvoiceSummaryExcluded } from '../../services/printSettings';
import { type DentalCase } from '../../types';
import { saveNotificationConfig, announceNotificationConfigChanged } from '../../services/notificationSettings';
import { closeMonth } from '../../services/monthClose';
import { loadSlaSettings, saveSlaSettings, computeSlaDueDate } from '../../services/prioritySla';
import { groqEnabled } from '../../services/voiceGroq';
import { loadJarvisKeyPresence } from '../../services/jarvisAi';
import { auditRepo } from '../../db/repos';
import { recordClip, transcribeWithGroq, type RecordingHandle } from '../../services/voiceGroqStt';
import type { WriteCommand } from '../../services/voiceWrite';
import { jarvisAuditChange, jarvisChangeBefore, jarvisDurableAuditRow, recordJarvisAction } from '../../services/jarvisAudit';
import { draftOutcomeText, type VoiceDraft } from '../../services/voiceDraft';
import { enqueueApproval, needsApproval, subscribeConfirmation, takeConfirmation } from '../../services/voiceApprovals';
import { addWatchRule, describeWatchRule, removeWatchRule } from '../../services/jarvisWatch';
import { rememberAppliedWrite } from '../../services/voiceUndo';
import { selectCasesToAutoArchive } from '../../context/hooks/autoArchive';
import { getTodayStr } from '../../utils/dateUtils';
import { invoiceBalanceDue } from '../../services/financeDomain';

type ShellStatus = 'idle' | 'listening' | 'thinking' | 'typing' | 'locked' | 'error' | 'done';

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e?: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

const getRecognition = (): SpeechRecognitionLike | null => {
  const w = window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike };
  const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = 'en-PK';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  return rec;
};

/** Resolve a clinic hint to exactly one clinic, or nothing. A write never
    guesses between two matching clinics. */
const findLabByHint = (labs: { id: string; name: string }[], hint?: string): { id: string; name: string } | null => {
  const h = (hint || '').trim().toLowerCase();
  if (!h) return null;
  const exact = labs.find((l) => l.name.toLowerCase() === h);
  if (exact) return exact;
  const contains = labs.filter((l) => l.name.toLowerCase().includes(h));
  // One match, or none: two clinics matching a hint is a question, never a pick.
  return contains.length === 1 ? contains[0] : null;
};

/** Push-to-talk + offline answers. Every write is confirmed at a gate first. */
/* Gate vocabulary, not intent routing: a closed set of yes/no words so a
   confirmation cannot be talked into existence. Urdu / Roman-Urdu is included
   because that is how the counter actually answers. */
const GATE_YES = /^(confirm|confirmed|yes|yeah|yep|ok|okay|do it|go ahead|proceed|apply|save it|haan|han|ha|ji|ji haan|theek|theek hai|thik hai|bilkul|sahi|acha|achha|kardo|kar do)\.?$/i;
const GATE_NO = /^(no|nope|cancel|cancelled|stop|nahi|nahin|na|mat karo|rehne do)\.?$/i;

export const VoiceShell: React.FC = () => {
  const {
    user, currentView, userPreferences, labs, invoices, advancePayments, accountAdjustments, cases,
    caseTypes, labContacts, labAddresses, pricingOverrides, qcInspections, caseNotes, caseAttachments,
    templates, doctorPreferences, allPayments, reconciliationItems, auditEvents, savedVouchers,
    addLabContact, addLabAddress, addPricingOverride, addCase, applyAdvanceCreditV2, bulkMarkPaid,
    recordTransactionV2, recordAdvanceDepositV2, setCurrentView, addLab, updateLab, updateCase, addCaseNote, recordQcCase, archiveCase,
    restoreCase, deleteCasePermanently, saveAsTemplate,
    deleteCaseNote, deleteCaseAttachment, deleteLab, deleteLabContact, deleteLabAddress,
    deletePricingOverride, setDoctorPreferredLab, addCaseType, updateCaseType, deleteCaseType,
    recordAccountAdjustment, deleteAccountAdjustment, deletePaymentV2, updatePaymentAmountV2,
    deleteInvoice, issueCreditNoteV2, reconcileItemV2, flagReconciliationExceptionV2,
    saveVoucherToSystem, deleteSavedVoucher,
  } = useApp();
  const [open, setOpen] = useState(false);
  const [online, setOnline] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [memoryCount, setMemoryCount] = useState(() => listMemories().length);
  const [status, setStatus] = useState<ShellStatus>('idle');
  const [query, setQuery] = useState('');
  const [answer, setAnswer] = useState('');
  const [typedConfirm, setTypedConfirm] = useState('');
  const [expectTyped, setExpectTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /* Destructive actions only: the typed-token red gate (audit F2 destructive). */
  const [pending, setPending] = useState<WriteCommand | null>(null);
  const [pendingRisk, setPendingRisk] = useState<'write' | 'destructive'>('write');
  const [pendingNote, setPendingNote] = useState('');
  /* A multi-step plan: one card, confirmed once, applied in order. */
  const [pendingDraft, setPendingDraft] = useState<VoiceDraft | null>(null);
  /* Everything this session asked and was told — the console's feed. Newest
     first; a turn stays flagged `pending` while its confirmation gate is open
     so the feed does not show a change that has not happened. */
  const [turns, setTurns] = useState<VoiceTurn[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const cloudStop = useRef<null | (() => void)>(null);
  /* Set when the operator answers a pending write with something other than
     yes/no — the model is then told which proposal is being revised. */
  const revisionRef = useRef<string | undefined>(undefined);
  /* One trace id per request; every audit row for it — proposal, refusal,
     applied write — carries the same id. */
  const turnTrace = useRef<string>('');
  /* 2–4 answers a tool offered instead of guessing; picking one is a new turn. */
  const [choices, setChoices] = useState<string[]>([]);

  const voiceEnabled = !!userPreferences?.voice_enabled;
  /* Key presence lives in the desktop backend; ask once and keep it in state so
     the mic hint and the cloud-mic path agree with reality. */
  const [groqReady, setGroqReady] = useState(() => groqEnabled());
  useEffect(() => {
    let alive = true;
    void loadJarvisKeyPresence().then(() => { if (alive) setGroqReady(groqEnabled()); });
    return () => { alive = false; };
  }, []);
  /* Cloud mic (Groq Whisper) works in Tauri/WebView2 whenever a Groq key is
     configured â€” it uses fetch + getUserMedia + MediaRecorder, no
     SpeechRecognition API needed. The built-in Chrome/Edge recognizer does not
     exist in WebView2, so cloud mic is the only reliable speech-input path on
     desktop. */
  const cloudMic = groqReady && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

  /* â”€â”€ Always-On Mic (VAD + Groq Whisper) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      While the orb is open and Always Listen is enabled, a poller watches
      the microphone RMS. When speech starts it begins a Groq Whisper capture;
      when speech ends it transcribes and submits. Submission goes through
      `submit()` so every gate (amber writes, typed-token destructive) still
      applies exactly as in push-to-talk. */
  const vadRef = useRef<{ stream: MediaStream; ctx: AudioContext; timer: number } | null>(null);
  const busyRef = useRef(busy); busyRef.current = busy;
  /* Assigned lazily in startAlwaysOn: it runs from the effect, by which time
     `submit` below is initialized. */
  const submitRef = useRef<((raw?: string) => Promise<void>) | null>(null);
  const SPEECH_START_RMS = 0.045;
  const SPEECH_END_RMS = 0.012;

  const stopAlwaysOn = () => {
    const v = vadRef.current;
    vadRef.current = null;
    if (v) {
      window.clearTimeout(v.timer);
      v.stream.getTracks().forEach((t) => t.stop());
      void v.ctx.close();
    }
  };

  const startAlwaysOn = () => {
    if (!cloudMic || busyRef.current) return;
    void (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        submitRef.current = submit;
        const ctx = new AudioContext();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        source.connect(analyser);
        analyser.fftSize = 256;
        const samples = new Float32Array(analyser.frequencyBinCount);
        let recording = false;
        let handle: RecordingHandle | null = null;

        const poll = async () => {
          if (!analyser) return;
          if (!busyRef.current) {
            analyser.getFloatTimeDomainData(samples);
            let sumSq = 0;
            for (let i = 0; i < samples.length; i++) { sumSq += samples[i] * samples[i]; }
            const rms = Math.sqrt(sumSq / samples.length);
            if (rms > SPEECH_START_RMS && !recording) {
              recording = true;
              setStatus('listening');
              setAnswer('Speak now â€” transcribingâ€¦');
              try {
                handle = await recordClip();
              } catch {
                recording = false;
                setStatus('idle');
                setAnswer('Microphone busy or unavailable â€” type your question instead.');
              }
            } else if (rms < SPEECH_END_RMS && recording) {
              recording = false;
              const done = handle;
              handle = null;
              setStatus('idle');
              setAnswer('Listening (always-on)');
              void done?.stop()
                .then((blob: Blob) => transcribeWithGroq(blob))
                .then((text: string | null) => {
                  if (text) {
                    setQuery(text);
                    if (submitRef.current) void submitRef.current(text);
                  } else {
                    setAnswer('I didnâ€™t catch that â€” try again, or type the question.');
                  }
                })
                .catch(() => { /* ignore */ });
            }
          }
          if (vadRef.current) {
            vadRef.current.timer = window.setTimeout(poll, 300);
          }
        };

        const timer = window.setTimeout(poll, 300);
        vadRef.current = { stream, ctx, timer };
        void ctx.resume();
      } catch (err) {
        stopAlwaysOn();
        setStatus('error');
        setAnswer(err instanceof Error && err.name === 'NotAllowedError'
          ? 'Microphone access is blocked. Allow microphone for this app in your system settings, then try again.'
          : 'Always-on mic unavailable â€” type your questions instead.');
      }
    })();
  };
  const locked = useMemo(() => {
    const id = moduleForView(currentView);
    if (!id) return false;
    return isViewProtected(id, currentView) && !isModuleUnlocked(id);
  }, [currentView]);

  const close = () => { stopAlwaysOn(); setOpen(false); setExpanded(false); setStatus('idle'); cancelSpeech(); recRef.current?.stop(); cloudStop.current?.(); cloudStop.current = null; };

  /* One line per exchange, kept for the console feed (and only there). */
  const noteTurn = (question: string, reply: string, toolId?: string, awaitingGate = false) => {
    setTurns((prev) => [
      { id: `${Date.now()}-${prev.length}`, question, answer: reply, toolId, at: new Date().toISOString(), pending: awaitingGate },
      ...prev,
    ].slice(0, 24));
  };
  const dropPendingTurns = () => setTurns((prev) => prev.filter((t) => !t.pending));
  const toggle = () => {
    if (locked) { setStatus('locked'); setAnswer('This module is locked.'); return; }
    setOpen((v) => { const next = !v; if (next) setStatus('idle'); return next; });
  };

  /** Record one AI action in the live trail (Settings → Jarvis Audit) and, for
      writes, in the durable `audit_events` history so it survives a restart.
      `outcome` is what actually happened: passing a gate is not applying the
      change, so a refused or failed write is recorded as FAILED, never as an
      applied one. */
  const auditAiAction = (
    action: string,
    target: string | null,
    cmd: WriteCommand | null,
    risk: 'read' | 'write' | 'destructive',
    confirmed: boolean,
    outcome: 'applied' | 'failed' = 'applied',
    error: string | null = null,
  ) => {
    const { before, after } = cmd ? jarvisAuditChange(cmd, { cases, labs }) : { before: null, after: null };
    recordJarvisAction({
      userId: user?.id ?? null, action, target, before, after, risk, confirmed,
      traceId: turnTrace.current || undefined,
      failed: outcome === 'failed',
    });
    if (risk === 'read') return;
    try {
      auditRepo.log(jarvisDurableAuditRow({
        actor: user?.name || 'Jarvis',
        action,
        target,
        before,
        after,
        risk,
        confirmed,
        outcome,
        error,
        traceId: turnTrace.current || undefined,
      }));
    } catch {
      /* The live trail already holds it, and a write must never fail because
         the audit row could not be appended. */
    }
  };

  /* Every write parks in a gate before it commits — the shell never applies a
     change the operator has not seen. Non-destructive writes take the amber
     confirmation (spoken or typed "confirm"); destructive actions take the red
     typed-token gate, where spoken confirmation is deliberately not accepted.
     The audit entry is recorded as unconfirmed here and only flips to
     `confirmed: true` when the gate is actually passed. */
  const queueWrite = (cmd: WriteCommand, note: string, risk: 'write' | 'destructive') => {
    auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, risk, false);
    setPending(cmd);
    setPendingRisk(risk);
    setPendingNote(note);
    setStatus('done');
    if (risk === 'destructive') {
      const want = cmd.kind === 'purgeCase' ? `PURGE ${cmd.caseNumber}` : `DELETE ${cmd.caseNumber}`;
      setExpectTyped(want);
      setAnswer(`DESTRUCTIVE â€” type â€œ${want}â€ to confirm. This cannot be undone.`);
      return;
    }
    setExpectTyped(null);
    setAnswer(note);
  };

  /** A plan is one card: every step listed, confirmed once, applied in order. */
  const queueDraft = (draft: VoiceDraft) => {
    for (const step of draft.steps) {
      auditAiAction(step.pending.kind, step.pending.caseNumber || step.pending.clinicHint || null, step.pending, 'write', false);
    }
    setPending(null);
    setExpectTyped(null);
    setPendingDraft(draft);
    setPendingRisk('write');
    setPendingNote(draft.summary);
    setStatus('done');
    setAnswer(draft.summary);
  };

  /** What a successful write replaced, so "undo that" can propose the inverse. */
  const noteApplied = (cmd: WriteCommand) => {
    rememberAppliedWrite(cmd, jarvisChangeBefore(cmd, { cases, labs }));
  };

  /** Everything the tools read: the same live records the screens show. */
  const toolCtx = (): VoiceToolContext => ({
    labs: labs || [], invoices: invoices || [], advancePayments: advancePayments || [], accountAdjustments: accountAdjustments || [], cases: cases || [],
    caseTypes: caseTypes || [], labContacts: labContacts || [], labAddresses: labAddresses || [], pricingOverrides: pricingOverrides || [],
    qcInspections: qcInspections || [], caseNotes: caseNotes || {}, caseAttachments: caseAttachments || {},
    templates: templates || [], doctorPreferences: doctorPreferences || [], allPayments: allPayments || [],
    reconciliationItems: reconciliationItems || [], auditEvents: auditEvents || [], user,
    allowClinicalDetail: !!userPreferences?.voice_read_clinical_detail,
    api: {
      labs: labs || [], invoices: invoices || [], cases: cases || [],
      advancePayments: advancePayments || [],
      setCurrentView, addLab, updateLab, updateCase, addCaseNote, recordQcCase, archiveCase, recordTransactionV2, recordAdvanceDepositV2,
    },
  });

  const submit = async (raw?: string) => {
    const text = (raw ?? query).trim();
    if (!text || busy) return;
    turnTrace.current = newTraceId();
    setChoices([]);
    /* Destructive confirmation â€” accept typed token OR spoken token match. */
    if (pending && pendingRisk === 'destructive') {
      const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();
      const want = norm(expectTyped || '');
      const typedOk = typedMatch();
      const spokenOk = !!want && norm(text) === want;
      if (typedOk || spokenOk) {
        const cmd = pending;
        setPending(null);
        setPendingNote('');
        dropPendingTurns();
        setExpectTyped(null);
        setTypedConfirm('');
        /* The token is approval, not evidence: the audit row is written once
           the write has run, and says FAILED when it did not apply. */
        const outcome = await executeWrite(cmd);
        auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, 'destructive', true,
          outcome.ok ? 'applied' : 'failed', outcome.error);
        if (outcome.ok) noteApplied(cmd);
        return;
      }
      setStatus('typing');
      setAnswer(`Say â€œ${expectTyped}â€ or type it to confirm â€” this cannot be undone.`);
      return;
    }
    /* Amber confirmation for writes — spoken or typed "confirm" is enough,
       per the project's confirmation contract. Anything else is treated as a
       fresh command, so the operator can just say the corrected thing. */
    if (pending && pendingRisk === 'write') {
      if (GATE_NO.test(text.trim())) {
        cancelPending();
        setStatus('idle');
        setAnswer('Cancelled — nothing was changed.');
        return;
      }
      if (GATE_YES.test(text.trim())) {
        const cmd = pending;
        setPending(null);
        setPendingNote('');
        dropPendingTurns();
        setStatus('thinking');
        setBusy(true);
        try {
          const outcome = await executeWrite(cmd);
          auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, 'write', true,
            outcome.ok ? 'applied' : 'failed', outcome.error);
          if (outcome.ok) noteApplied(cmd);
        } catch {
          const message = 'Something went wrong applying that change.';
          auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, 'write', true, 'failed', message);
          setStatus('error');
          setAnswer(message);
        } finally {
          setBusy(false);
        }
        return;
      }
      /* A replaced proposal is not a rejected one: expensive and destructive
         writes are held in the approval queue rather than lost the moment the
         operator says something else. Approving one re-enters this same gate. */
      if (needsApproval(pending, pendingRisk)) {
        enqueueApproval({ summary: pendingNote, risk: pendingRisk, cmd: pending });
      }
      revisionRef.current = pendingNote;
      cancelPending();
      /* fall through â€” the new sentence goes to the agentic loop below */
    }
    /* A plan is confirmed once. Each step runs in order and reports its own
       outcome; a failure stops the rest, because later steps may lean on the
       earlier ones. */
    if (pendingDraft) {
      if (GATE_NO.test(text.trim())) {
        setPendingDraft(null);
        cancelPending();
        setStatus('idle');
        setAnswer('Cancelled — nothing was changed.');
        return;
      }
      if (GATE_YES.test(text.trim())) {
        const draft = pendingDraft;
        setPendingDraft(null);
        setPendingNote('');
        dropPendingTurns();
        setStatus('thinking');
        setBusy(true);
        const outcomes: Array<{ summary: string; ok: boolean; error: string | null }> = [];
        try {
          for (const step of draft.steps) {
            const outcome = await executeWrite(step.pending);
            auditAiAction(step.pending.kind, step.pending.caseNumber || step.pending.clinicHint || null, step.pending, 'write', true,
              outcome.ok ? 'applied' : 'failed', outcome.error);
            if (outcome.ok) noteApplied(step.pending);
            outcomes.push({ summary: step.summary, ok: outcome.ok, error: outcome.error });
            if (!outcome.ok) break;
          }
        } catch {
          outcomes.push({ summary: 'ran into an error', ok: false, error: 'the app threw while applying this step' });
        } finally {
          setBusy(false);
        }
        const report = draftOutcomeText(outcomes, draft.steps.length);
        setAnswer(report);
        setStatus(outcomes.length === draft.steps.length && outcomes.every((o) => o.ok) ? 'done' : 'error');
        noteTurn(draft.summary, report, 'draft');
        return;
      }
      revisionRef.current = pendingDraft.summary;
      setPendingDraft(null);
      cancelPending();
      /* fall through — the new sentence goes to the agentic loop below */
    }

    /* Everything â€” reads, writes, navigation â€” goes through the agentic loop
       (Groq tool calling) below. No fixed-phrase routing, no slot interviews. */
    setBusy(true);
    setAnswer('');
    try {
      setStatus('thinking');
      const result = await askAssistant(text, toolCtx(), revisionRef.current);
      if (result.navigateTo) {
        setCurrentView(result.navigateTo);
        auditAiAction('navigate', result.navigateTo, null, 'read', true);
      }
      if (result.draft) {
        // A plan is one card: every step listed, one confirmation, applied in order.
        queueDraft(result.draft);
        noteTurn(text, result.draft.summary, 'draft', true);
        setBusy(false);
        return;
      }
      if (result.pendingWrite) {
        // Every write parks in a gate: red typed-token for destructive actions,
        // amber confirmation for everything else. Nothing commits on the AI's
        // say-so alone, and the audit line stays unconfirmed until it does.
        const gateRisk = result.risk === 'destructive' ? 'destructive' : 'write';
        queueWrite(result.pendingWrite, result.text || text, gateRisk);
        noteTurn(text, result.text || text, result.pendingWrite.kind, true);
        setBusy(false);
        return;
      }
      // The registry tool id is the honest "what" for a read; the view is where it happened.
      auditAiAction(result.toolId ?? 'read', currentView, null, 'read', true);
      setAnswer(result.text);
      setChoices(result.choices ?? []);
      noteTurn(text, result.text, result.toolId);
      setMemoryCount(listMemories().length);
      setStatus('done');
      speak(result.text, {
        rate: userPreferences?.voice_tts_rate, voiceUri: userPreferences?.voice_tts_voice_uri,
        locale: userPreferences?.voice_locale || 'en-PK',
        allowClinicalDetail: !!userPreferences?.voice_read_clinical_detail,
      });
    } catch {
      setStatus('error');
      setAnswer('Something went wrong. Try again.');
    } finally {
      setBusy(false);
      setQuery('');
      revisionRef.current = undefined;
    }
  };

  /* Phase 2 — Jarvis opens the day. The briefing is computed by the registry
     tool from the same engines the screens read (no model call, nothing
     invented) and is shown once per day, the first time the panel opens. */
  const briefingShown = useRef(false);
  useEffect(() => {
    if (!open || briefingShown.current) return;
    briefingShown.current = true;
    const today = new Date().toISOString().slice(0, 10);
    const KEY = 'jarvis:briefing:day';
    try { if (window.localStorage.getItem(KEY) === today) return; } catch { /* storage denied */ }
    const tool = VOICE_TOOLS.find((t) => t.id === 'briefing');
    if (!tool) return;
    void (async () => {
      try {
        const res = await tool.run(toolCtx(), {});
        if (!res || res.kind !== 'read' || !res.text) return;
        setAnswer(res.text);
        setStatus('done');
        noteTurn('Morning briefing', res.text, 'briefing');
        try { window.localStorage.setItem(KEY, today); } catch { /* best effort */ }
      } catch { /* a briefing is a nicety — never a blocker */ }
    })();
  }, [open]);

  /* Settings → Jarvis hands a held proposal, or the last reversible change, back
     to this card. It lands on the same gate a spoken request would: nothing is
     applied by the handoff itself. */
  const queueWriteRef = useRef(queueWrite);
  useEffect(() => { queueWriteRef.current = queueWrite; });
  useEffect(() => subscribeConfirmation(() => {
    const handoff = takeConfirmation();
    if (!handoff) return;
    setOpen(true);
    setBusy(false);
    queueWriteRef.current(handoff.cmd, handoff.summary, handoff.risk);
  }), []);

  /* A gate belongs to the operator who opened it: when the signed-in user
     changes (or signs out), no half-confirmed write stays on the card. */
  const gateOwnerRef = useRef<string | null>(null);
  useEffect(() => {
    const owner = user?.id ?? null;
    if (gateOwnerRef.current === owner) return;
    gateOwnerRef.current = owner;
    setPending(null);
    setPendingDraft(null);
    setPendingNote('');
    setExpectTyped(null);
    setTypedConfirm('');
  }, [user?.id]);

  const resolveClinicForWrite = (hint: string) => {
    const clinic = findLabByHint(labs || [], hint);
    if (!clinic) return { candidates: (labs || []).filter((l) => l.name.toLowerCase().includes(hint.toLowerCase())).map((l) => l.name).slice(0, 4) };
    return { clinic: { id: clinic.id, name: clinic.name } };
  };

  const deny = (action: string) => {
    if (!user) return 'Sign in required.';
    return can(user, action) ? null : `Requires the â€œ${action}â€ permission.`;
  };

  const cancelPending = () => { dropPendingTurns(); setPendingDraft(null); setPending(null); setPendingNote(''); setExpectTyped(null); setStatus('idle'); setAnswer(''); cancelSpeech(); };
  const findCaseByNumber = (num: string): DentalCase | null => (cases || []).find((c) => c.case_number === num) || null;

  /* Destructive confirm: require typing the token shown in the red banner
     (accepted from the typed-confirm input or the main input). Spoken
     "confirm" is intentionally rejected for destructive actions. */
  const typedMatch = (): boolean => {
    if (!pending) return false;
    const want = (expectTyped || '').replace(/\s+/g, '').toUpperCase();
    const typed = ((typedConfirm || query) || '').replace(/\s+/g, '').toUpperCase();
    return !!want && typed === want;
  };

  /* What a write actually did. The gates log from this instead of from the
     approval, so a write a permission check refused, a lookup missed or the
     repo threw on cannot read as applied. */
  type WriteResult = { ok: boolean; error: string | null };
  const WRITE_OK: WriteResult = { ok: true, error: null };
  /** Report a write that did not go through, and hand the reason to the gate. */
  const failed = (message: string): WriteResult => {
    setStatus('error');
    setAnswer(message);
    return { ok: false, error: message };
  };

  const executeWrite = (cmd: WriteCommand): WriteResult => {
    if (!cmd) return WRITE_OK;
    if (cmd.kind === 'watchAdd' && cmd.watchRule) {
      try {
        const stored = addWatchRule(cmd.watchRule);
        setAnswer(`Watching ${describeWatchRule(stored)}. The reminder sweeps raise it in your inbox when it trips.`);
        setStatus('done');
      } catch (err) {
        return failed(err instanceof Error ? err.message : 'Could not store that watch rule.');
      }
      return WRITE_OK;
    }
    if (cmd.kind === 'watchRemove') {
      const removed = removeWatchRule(cmd.watchId || cmd.clinicHint);
      setAnswer(removed ? `Stopped watching ${describeWatchRule(removed)}.` : 'That watch rule is not set.');
      setStatus('done');
      return WRITE_OK;
    }
    if (cmd.kind === 'createClinic') {
      try {
        const created = addLab({
          name: cmd.clinicHint,
          contact_person: '',
          phone: '',
          email: '',
          address: '',
          doctor_name: '',
          code: '',
          notes: pendingNote || 'Created by voice assistant',
          opening_balance: 0,
          opening_balance_type: 'debit',
        });
        setAnswer(`Clinic â€œ${created.name}â€ created. Open Settings or the directory to add doctor, phone and pricing.`);
        setStatus('done');
      } catch (err) {
        return failed(err instanceof Error ? err.message : 'Could not create the clinic.');
      }
      return WRITE_OK;
    }
    if (cmd.kind === 'setCaseStatus' && cmd.caseNumber && cmd.targetStatus) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = (cases || []).find((c) => c.case_number === cmd.caseNumber);
      if (!target) {
        return failed(`No case ${cmd.caseNumber} found.`);
      }
      try {
        updateCase(target.id, { status: cmd.targetStatus } as never, `Voice: moved to ${cmd.targetStatus}`);
        setAnswer(`Case ${cmd.caseNumber} moved to ${cmd.targetStatus}.`);
        setStatus('done');
      } catch (err) {
        return failed(err instanceof Error ? err.message : 'Could not move the case.');
      }
      return WRITE_OK;
    }
    if (cmd.kind === 'caseUpdateFields' && cmd.caseNumber) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        const fields = (cmd.updateFields || {}) as never;
        updateCase(target.id, fields, `Voice: updated case fields`);
        const parts = Object.entries(cmd.updateFields || {}).map(([k, v]) => `${k} = ${v}`).join(', ');
        setAnswer(`Case ${cmd.caseNumber} updated â€” ${parts}.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'casePriority' && cmd.caseNumber && cmd.priority) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        updateCase(target.id, { priority: cmd.priority } as never, `Voice: priority ${cmd.priority}`);
        setAnswer(`Priority of ${cmd.caseNumber} set to â€œ${cmd.priority}â€.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not set the priority.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'bulkCaseStatus' && cmd.bulkCaseNumbers?.length && cmd.targetStatus) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const moved: string[] = [];
      const missing: string[] = [];
      for (const num of cmd.bulkCaseNumbers) {
        const target = findCaseByNumber(num);
        if (!target) { missing.push(num); continue; }
        updateCase(target.id, { status: cmd.targetStatus } as never, `Voice: bulk move to ${cmd.targetStatus}`);
        moved.push(num);
      }
      if (!moved.length) {
        return failed(missing.length ? `No case(s) found: ${missing.join(', ')}.` : 'Nothing matched those case numbers.');
      }
      setAnswer(`Moved ${moved.length} case(s) to â€œ${cmd.targetStatus}â€${missing.length ? ` â€” not found: ${missing.join(', ')}` : ''}.`);
      setStatus('done'); setPending(null); setPendingNote(''); return WRITE_OK;
    }
    if (cmd.kind === 'restoreCase' && cmd.caseNumber) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        restoreCase(target.id);
        setAnswer(`Case ${cmd.caseNumber} restored to the workstation.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not restore the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'caseTemplateSave' && cmd.caseNumber && cmd.templateName) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        saveAsTemplate(cmd.templateName, target);
        setAnswer(`Template â€œ${cmd.templateName}â€ saved from ${cmd.caseNumber}.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save the template.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteCase' && cmd.caseNumber) {
      const blocked = deny('case:delete');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        deleteCasePermanently(target.id);
        setAnswer(`Case ${cmd.caseNumber} deleted permanently.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'purgeCase' && cmd.caseNumber) {
      const blocked = deny('case:delete');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        deleteCasePermanently(target.id);
        setAnswer(`Case ${cmd.caseNumber} purged â€” case, notes, attachments and QC data removed.`);
        setStatus('done'); setPending(null); setPendingNote('');      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not purge the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'updateClinicDoctor' && cmd.doctorName) {
      const blocked = deny('clinic:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) {
        return failed('I could not match that clinic. Tell me the clinic name again.');
      }
      try {
        updateLab(chosen.id, { contact_person: cmd.doctorName, doctor_name: cmd.doctorName });
        setAnswer(`Doctor for ${chosen.name} set to ${cmd.doctorName}.`);
        setStatus('done');
      } catch (err) {
        return failed(err instanceof Error ? err.message : 'Could not update the doctor.');
      }
      return WRITE_OK;
    }
    if (cmd.kind === 'addCaseNote' && cmd.caseNumber && cmd.noteText) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = (cases || []).find((c) => c.case_number === cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        addCaseNote(target.id, cmd.noteText, user?.name || 'Voice');
        setAnswer(`Note added on ${cmd.caseNumber}.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not add the note.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'recordQc' && cmd.caseNumber && cmd.qcResult) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = (cases || []).find((c) => c.case_number === cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      try {
        const receipt = recordQcCase({
          action: 'record',
          case_id: target.id,
          result: cmd.qcResult,
          reason_code: cmd.qcReason as never,
          inspector: user?.name || 'Voice',
        });
        const after = receipt?.status_after ? ` Case moved to ${receipt.status_after}.` : '';
        setAnswer(`QC ${cmd.qcResult.toUpperCase()} recorded on ${cmd.caseNumber}.${after}`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not record the QC result.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'bulkArchive') {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const due = selectCasesToAutoArchive(cases || [], new Date(`${getTodayStr()}T00:00:00`));
      if (!due.length) { return failed('Nothing to archive now â€” no delivered case is more than 30 days past delivery.'); }
      let archived = 0;
      for (const c of due) {
        try { archiveCase(c.id); archived += 1; } catch { /* keep going */ }
      }
      setAnswer(`Archived ${archived} delivered case${archived === 1 ? '' : 's'} from more than 30 days ago.`);
      setStatus('done'); setPending(null); return WRITE_OK;
    }
    if (cmd.kind === 'archiveCase' && cmd.caseNumber) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = (cases || []).find((c) => c.case_number === cmd.caseNumber);
      if (!target) { return failed(`No case ${cmd.caseNumber} found.`); }
      if (target.status !== 'delivered') { return failed(`Case ${cmd.caseNumber} is "${target.status}" â€” archive works on delivered cases only.`); }
      try {
        archiveCase(target.id);
        setAnswer(`Case ${cmd.caseNumber} archived.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not archive the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'updateClinicField' && cmd.field && cmd.value) {
      const blocked = deny('clinic:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) { return failed('I could not match that clinic. Tell me the clinic name again.'); }
      try {
        const updates: Record<string, string> = cmd.field === 'doctor'
          ? { contact_person: cmd.value, doctor_name: cmd.value }
          : { [cmd.field]: cmd.value };
        updateLab(chosen.id, updates);
        setAnswer(`${cmd.field} for ${chosen.name} updated.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the clinic.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'createCase' && cmd.patientName && cmd.clinicHint && cmd.caseTypeName) {
      const blocked = deny('case:create');
      if (blocked) { return failed(blocked); }
      const clinic = findLabByHint(labs || [], cmd.clinicHint!);
      const ct = (caseTypes || []).find((c) => c.name.toLowerCase() === cmd.caseTypeName!.toLowerCase());
      if (!clinic || !ct) { return failed('Could not resolve the clinic or case type.'); }
      try {
        const created = addCase({
          lab_id: clinic.id, lab_name: clinic.name,
          case_type_id: ct.id, case_type_name: ct.name,
          doctor_name: cmd.doctorName || 'Voice',
          selected_teeth: cmd.teeth ?? [], shade: cmd.shade,
          delivery_date: cmd.deliveryDate!,
          priority: (cmd.priority as never) ?? 'normal', price: cmd.amount, discount: 0, final_price: cmd.amount,
          status: 'received', patient_name: cmd.patientName,
        } as never);
        setAnswer(`Case created for ${cmd.patientName} at ${clinic.name} â€” ${ct.name}, PKR ${cmd.amount.toLocaleString()}. Case number: ${created.case_number}.`);
        setStatus('done'); setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not create the case.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'addClinicContact' || cmd.kind === 'addClinicAddress' || cmd.kind === 'addPricingOverride') {
      const action = cmd.kind === 'addPricingOverride' ? 'pricing:edit' : 'contacts:edit';
      const blocked = deny(action);
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint || '');
      if (!chosen) { return failed('I could not match that clinic. Tell me the clinic name again.'); }
      try {
        if (cmd.kind === 'addClinicContact') {
          addLabContact({ lab_id: chosen.id, name: cmd.contactName!, phone: cmd.contactPhone!, email: cmd.contactEmail ?? '', role: cmd.contactRole || undefined, notes: 'Added by voice assistant', is_primary: !!cmd.isPrimary });
          setAnswer(`Contact â€œ${cmd.contactName}â€ added to ${chosen.name}${cmd.isPrimary ? ' as primary' : ''}.`);
        } else if (cmd.kind === 'addClinicAddress') {
          addLabAddress({ lab_id: chosen.id, type: cmd.addressType!, street: cmd.street!, city: cmd.city!, state: cmd.state!, postal_code: cmd.postalCode!, country: cmd.country!, is_default: !!cmd.isDefault });
          setAnswer(`${cmd.addressType} address added for ${chosen.name}${cmd.isDefault ? ' as default' : ''}.`);
        } else {
          addPricingOverride({ lab_id: chosen.id, case_type_id: cmd.caseTypeId!, case_type_name: cmd.caseTypeName!, standard_price: cmd.standardPrice!, custom_price: cmd.customPrice!, discount_percentage: cmd.discountPercentage, effective_date: cmd.effectiveDate });
          setAnswer(`Pricing override set for ${cmd.caseTypeName} at ${chosen.name}: PKR ${cmd.customPrice?.toLocaleString()}.`);
        }
        setStatus('done'); setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'applyAdvance' && cmd.invoiceNumber) {
      const blocked = deny('payment:record');
      if (blocked) { return failed(blocked); }
      const inv = (invoices || []).find((i) => i.invoice_number.toUpperCase() === cmd.invoiceNumber!.toUpperCase());
      if (!inv) { return failed(`No invoice ${cmd.invoiceNumber} found.`); }
      try {
        const ok = applyAdvanceCreditV2({ clinicId: inv.lab_id, invoiceId: inv.id, amount: cmd.amount, notes: 'Voice-applied advance' });
        if (!ok) return failed(`Could not apply â€” the wallet balance or the invoice balance may have changed.`);
        setAnswer(`Advance of PKR ${cmd.amount.toLocaleString()} applied to ${inv.invoice_number} â€” receipt issued.`);
        setStatus('done'); setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not apply the advance.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'markPaid' && cmd.invoiceNumbers?.length) {
      if (user && !canPost(user, 'payment:bulk')) { return failed('Requires the â€œbulk settleâ€ permission.'); }
      const nums = new Set(cmd.invoiceNumbers.map((n) => n.toUpperCase()));
      const ids = (invoices || []).filter((i) => nums.has(i.invoice_number.toUpperCase())).map((i) => i.id);
      if (!ids.length) { return failed('No matching invoices remained.'); }
      try {
        bulkMarkPaid(ids);
        setAnswer(`${ids.length} invoice${ids.length > 1 ? 's' : ''} marked paid â€” payments journalled for PKR ${cmd.amount.toLocaleString()}.`);
        setStatus('done'); setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not mark paid.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'printSettingsSave') {
      const blocked = deny('print:edit');
      if (blocked) { return failed(blocked); }
      try {
        savePrintSettings(cmd.printSettings as never);
        setAnswer('Print settings saved.');
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save print settings.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'printSectionsSave' && cmd.docKind && cmd.sections) {
      const blocked = deny('print:edit');
      if (blocked) { return failed(blocked); }
      try {
        saveDocumentSections(cmd.docKind, cmd.sections);
        if (cmd.docKind === 'statement') setStatementBankExcluded(!cmd.sections.includes('bank'));
        if (cmd.docKind === 'invoice') setInvoiceSummaryExcluded(false);
        setAnswer(`${cmd.docKind} sections saved: ${cmd.sections.join(', ')}.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save print sections.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'notificationConfigSave') {
      const blocked = deny('notifications:edit');
      if (blocked) { return failed(blocked); }
      try {
        saveNotificationConfig(cmd.notification as never);
        announceNotificationConfigChanged();
        setAnswer('Notification configuration saved â€” sweeps will use the new cadence.');
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save notification config.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'closeMonth' && cmd.month && cmd.labId) {
      if (user && !canPost(user, 'payment:record')) { return failed('Requires the â€œRecord paymentâ€ permission to close a month.'); }
      try {
        closeMonth({ invoices: invoices || [], advancePayments: advancePayments || [], accountAdjustments: accountAdjustments || [], labs: labs || [], month: cmd.month, labId: cmd.labId, labName: cmd.labName, actor: user?.name || 'System' });
        setAnswer(`${cmd.month} closed for ${cmd.labName}. Nothing locks â€” corrections can re-close.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not close the month.'); }
      return WRITE_OK;
    }
    /* â”€â”€ Case management extras â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
    if (cmd.kind === 'deleteCaseNote' && cmd.caseNumber && cmd.noteText) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      const notes = target ? (caseNotes?.[target.id] || []) : [];
      const lower = cmd.noteText.toLowerCase();
      const hit = notes.find((n) => String(n.note_text || '').toLowerCase().includes(lower));
      if (!target || !hit) { return failed(`No note matching â€œ${cmd.noteText.slice(0, 50)}â€ on ${cmd.caseNumber}.`); }
      try {
        deleteCaseNote(target.id, hit.id);
        setAnswer(`Note removed from ${cmd.caseNumber}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the note.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteCaseAttachment' && cmd.caseNumber && cmd.fileName) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      const files = target ? (caseAttachments?.[target.id] || []) : [];
      const lower = cmd.fileName.toLowerCase();
      const hit = files.find((f) => String(f.filename || '').toLowerCase().includes(lower));
      if (!target || !hit) { return failed(`No attachment matching â€œ${cmd.fileName}â€ on ${cmd.caseNumber}.`); }
      try {
        deleteCaseAttachment(target.id, hit.id);
        setAnswer(`Attachment â€œ${hit.filename}â€ removed from ${cmd.caseNumber}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the attachment.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'createCaseFromTemplate' && cmd.templateName && cmd.clinicHint) {
      const blocked = deny('case:create');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      const tpl = (templates || []).find((t) => t.template_name.toLowerCase() === cmd.templateName!.toLowerCase())
        || (templates || []).find((t) => t.template_name.toLowerCase().includes(cmd.templateName!.toLowerCase()));
      if (!chosen || !tpl) { return failed('Could not match that template or clinic.'); }
      const ct = (caseTypes || []).find((t) => t.id === tpl.case_type_id);
      const price = Number(ct?.base_price || 0);
      try {
        const created = addCase({
          lab_id: chosen.id, lab_name: chosen.name,
          case_type_id: tpl.case_type_id, case_type_name: tpl.case_type_name,
          doctor_name: 'Voice', selected_teeth: tpl.selected_teeth || [], shade: tpl.shade,
          instructions: tpl.instructions, delivery_date: cmd.deliveryDate || computeSlaDueDate(tpl.default_priority || 'normal'),
          priority: tpl.default_priority || 'normal', price, discount: 0, final_price: price,
          status: 'received', patient_name: cmd.patientName || 'Template case',
        } as never);
        setAnswer(`Case created from template â€œ${tpl.template_name}â€ for ${cmd.patientName || 'the patient'} at ${chosen.name} â€” ${created.case_number}, PKR ${price.toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not create the case.'); }
      return WRITE_OK;
    }
    /* â”€â”€ Lab / clinic lifecycle â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
    if (cmd.kind === 'deleteLab') {
      const blocked = deny('clinic:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) { return failed('I could not match that clinic. Tell me the clinic name again.'); }
      try {
        deleteLab(chosen.id);
        setAnswer(`${chosen.name} deleted with all its cases, invoices and history.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the clinic.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteLabContact' && cmd.contactName) {
      const blocked = deny('contacts:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      const hit = chosen ? (labContacts || []).find((c) => c.lab_id === chosen.id && c.name.toLowerCase().includes(cmd.contactName!.toLowerCase())) : null;
      if (!chosen || !hit) { return failed(`No contact matching â€œ${cmd.contactName}â€ at that clinic.`); }
      try {
        deleteLabContact(hit.id);
        setAnswer(`Contact â€œ${hit.name}â€ removed from ${chosen.name}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the contact.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteLabAddress' && cmd.addressType) {
      const blocked = deny('contacts:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      const hit = chosen ? (labAddresses || []).find((a) => a.lab_id === chosen.id && a.type === cmd.addressType) : null;
      if (!chosen || !hit) { return failed(`No ${cmd.addressType} address on that clinic.`); }
      try {
        deleteLabAddress(hit.id);
        setAnswer(`${cmd.addressType} address removed from ${chosen.name}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the address.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deletePricingOverride' && cmd.caseTypeName) {
      const blocked = deny('pricing:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      const hit = chosen ? (pricingOverrides || []).find((p) => p.lab_id === chosen.id && p.case_type_name.toLowerCase().includes(cmd.caseTypeName!.toLowerCase())) : null;
      if (!chosen || !hit) { return failed(`No ${cmd.caseTypeName} price override at that clinic.`); }
      try {
        deletePricingOverride(hit.id);
        setAnswer(`${hit.case_type_name} price override removed from ${chosen.name}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the pricing override.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'setDoctorPreferredLab' && cmd.doctorName) {
      const blocked = deny('clinic:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) { return failed('I could not match that clinic.'); }
      try {
        setDoctorPreferredLab(cmd.doctorName, chosen.id, chosen.name);
        setAnswer(`Dr ${cmd.doctorName} now prefers ${chosen.name}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save the preference.'); }
      return WRITE_OK;
    }
    /* â”€â”€ Catalog extras â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
    if (cmd.kind === 'addCaseType' && cmd.caseTypeName) {
      const blocked = deny('catalog:edit');
      if (blocked) { return failed(blocked); }
      try {
        addCaseType({
          name: cmd.caseTypeName,
          base_price: Number(cmd.caseTypeBasePrice || 0),
          category: cmd.caseTypeCategory || undefined,
          lead_time_days: cmd.caseTypeLeaderDays || undefined,
          material_system: cmd.caseTypeMaterial || undefined,
          description: cmd.caseTypeDescription || undefined,
        } as never);
        setAnswer(`Case type â€œ${cmd.caseTypeName}â€ added at PKR ${Number(cmd.caseTypeBasePrice || 0).toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not add the case type.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'updateCaseType' && cmd.caseTypeName) {
      const blocked = deny('catalog:edit');
      if (blocked) { return failed(blocked); }
      const ct = (caseTypes || []).find((t) => t.name.toLowerCase() === cmd.caseTypeName!.toLowerCase())
        || (caseTypes || []).find((t) => t.name.toLowerCase().includes(cmd.caseTypeName!.toLowerCase()));
      if (!ct) { return failed(`No case type named â€œ${cmd.caseTypeName}â€.`); }
      try {
        updateCaseType(ct.id, {
          base_price: cmd.caseTypeBasePrice !== undefined ? Number(cmd.caseTypeBasePrice) : undefined,
          category: cmd.caseTypeCategory || undefined,
          lead_time_days: cmd.caseTypeLeaderDays !== undefined ? Number(cmd.caseTypeLeaderDays) : undefined,
          material_system: cmd.caseTypeMaterial || undefined,
          description: cmd.caseTypeDescription || undefined,
        } as never);
        setAnswer(`Case type â€œ${ct.name}â€ updated.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the case type.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteCaseType' && cmd.caseTypeName) {
      const blocked = deny('catalog:edit');
      if (blocked) { return failed(blocked); }
      const ct = (caseTypes || []).find((t) => t.name.toLowerCase() === cmd.caseTypeName!.toLowerCase())
        || (caseTypes || []).find((t) => t.name.toLowerCase().includes(cmd.caseTypeName!.toLowerCase()));
      if (!ct) { return failed(`No case type named â€œ${cmd.caseTypeName}â€.`); }
      try {
        deleteCaseType(ct.id);
        setAnswer(`Case type â€œ${ct.name}â€ deleted from the catalog.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the case type. A category may block it.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'slaSave' && cmd.slaDays) {
      try {
        const current = loadSlaSettings();
        saveSlaSettings({ ...current, ...Object.fromEntries(Object.entries(cmd.slaDays).filter(([, v]) => v !== undefined)) } as never);
        const next = loadSlaSettings();
        setAnswer(`SLA updated â€” urgent ${next.urgent}d, high ${next.high}d, normal ${next.normal}d, low ${next.low}d.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save SLA settings.'); }
      return WRITE_OK;
    }
    /* â”€â”€ Billing depth â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
    if (cmd.kind === 'recordAdjustment' && cmd.adjustmentType) {
      const blocked = deny('payment:record');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) { return failed('I could not match that clinic.'); }
      try {
        const adj = recordAccountAdjustment(chosen.id, cmd.adjustmentType, cmd.amount, cmd.reason || 'Recorded by voice');
        setAnswer(`${cmd.adjustmentType.replace(/_/g, ' ')} of PKR ${cmd.amount.toLocaleString()} recorded for ${chosen.name} â€” ${adj.adjustment_number}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not record the adjustment.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteAdjustment') {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      const hit = chosen ? (accountAdjustments || [])
        .filter((a) => a.lab_id === chosen.id)
        .filter((a) => !cmd.amount || Math.abs(Number(a.amount) - cmd.amount) < 0.005)
        .filter((a) => !cmd.referenceNumber || String(a.reference_number || '').toLowerCase().includes(cmd.referenceNumber.toLowerCase()))
        .slice(-1)[0] : null;
      if (!chosen || !hit) { return failed('No matching adjustment found. Say â€œlist adjustmentsâ€ first.'); }
      try {
        const ok = deleteAccountAdjustment(hit.id);
        if (!ok) return failed('Could not delete that adjustment.'); setAnswer(`${hit.adjustment_number || hit.id} deleted.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the adjustment.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deletePayment' && cmd.receiptNumber) {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const want = cmd.receiptNumber.toUpperCase();
      const hit = (allPayments || []).find((p) => [p.receipt_number, p.payment_number, p.id].filter(Boolean).some((x) => String(x).toUpperCase() === want));
      if (!hit) { return failed(`No payment ${cmd.receiptNumber} found. Say â€œlist paymentsâ€ first.`); }
      try {
        const ok = deletePaymentV2(hit.id);
        if (!ok) return failed('Could not delete that payment.'); setAnswer(`Payment ${cmd.receiptNumber} deleted and its allocation reversed.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the payment.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'updatePayment' && cmd.receiptNumber && cmd.newAmount) {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const want = cmd.receiptNumber.toUpperCase();
      const hit = (allPayments || []).find((p) => [p.receipt_number, p.payment_number, p.id].filter(Boolean).some((x) => String(x).toUpperCase() === want));
      if (!hit) { return failed(`No payment ${cmd.receiptNumber} found.`); }
      try {
        const ok = updatePaymentAmountV2(hit.id, cmd.newAmount);
        if (!ok) return failed('Refused â€” the new amount may overpay the invoice.'); setAnswer(`Payment ${cmd.receiptNumber} changed to PKR ${cmd.newAmount.toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the payment.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'issueCreditNote' && cmd.invoiceNumber) {
      const blocked = deny('payment:record');
      if (blocked) { return failed(blocked); }
      const inv = (invoices || []).find((i) => i.invoice_number.toUpperCase() === cmd.invoiceNumber!.toUpperCase());
      if (!inv) { return failed(`No invoice ${cmd.invoiceNumber} found.`); }
      try {
        const adj = issueCreditNoteV2({
          clinicId: inv.lab_id, invoiceId: inv.id, amount: cmd.amount,
          reasonCode: 'other', reasonText: cmd.reason || 'Issued by voice',
        });
        setAnswer(`Credit note issued on ${inv.invoice_number} for PKR ${cmd.amount.toLocaleString()} â€” ${adj.adjustment_number}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not issue the credit note.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteInvoice' && cmd.invoiceNumber) {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const inv = (invoices || []).find((i) => i.invoice_number.toUpperCase() === cmd.invoiceNumber!.toUpperCase());
      if (!inv) { return failed(`No invoice ${cmd.invoiceNumber} found.`); }
      try {
        deleteInvoice(inv.id);
        setAnswer(`Invoice ${cmd.invoiceNumber} deleted.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the invoice.'); }
      return WRITE_OK;
    }
    if ((cmd.kind === 'reconcileItem' || cmd.kind === 'flagReconciliation') && cmd.referenceNumber) {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const want = cmd.referenceNumber.toLowerCase();
      const hit = (reconciliationItems || []).find((r) => String(r.reference_number || '').toLowerCase().includes(want));
      if (!hit) { return failed(`No reconciliation item for â€œ${cmd.referenceNumber}â€.`); }
      try {
        if (cmd.kind === 'reconcileItem') {
          reconcileItemV2(hit.id, cmd.reason || 'Reconciled by voice');
          setAnswer(`Payment ${hit.reference_number} marked reconciled.`);
        } else {
          flagReconciliationExceptionV2(hit.id, cmd.reason || 'Flagged by voice');
          setAnswer(`Payment ${hit.reference_number} flagged â€” ${cmd.reason || 'exception recorded'}.`);
        }
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update reconciliation.'); }
      return WRITE_OK;
    }
    /* â”€â”€ Saved vouchers (job slips / invoice log) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
    if (cmd.kind === 'saveVoucher' && cmd.caseNumber) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`I canâ€™t find case ${cmd.caseNumber}.`); }
      const voucherType = cmd.voucherType || 'job_slip';
      try {
        const saved = saveVoucherToSystem({
          voucher_number: `${voucherType === 'invoice' ? 'INV-V' : 'SLIP'}-${target.case_number}`,
          voucher_type: voucherType,
          case_id: target.id,
          case_number: target.case_number,
          lab_name: target.lab_name,
          doctor_name: target.doctor_name,
          patient_name: target.patient_name,
          case_type_name: target.case_type_name,
          amount: voucherType === 'invoice' ? Number(target.final_price || 0) : undefined,
          notes: `Logged by voice${target.selected_teeth?.length ? ` â€” teeth ${target.selected_teeth.join(', ')}` : ''}`,
        });
        setAnswer(`${voucherType === 'invoice' ? 'Invoice' : 'Job slip'} voucher ${saved.voucher_number} logged for ${target.case_number}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not log the voucher.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteVoucher' && cmd.voucherNumber) {
      const blocked = deny('print:edit');
      if (blocked) { return failed(blocked); }
      const want = cmd.voucherNumber.toUpperCase();
      const hit = (savedVouchers || []).find((v) => v.voucher_number.toUpperCase() === want)
        || (savedVouchers || []).find((v) => v.voucher_number.toUpperCase().includes(want));
      if (!hit) { return failed(`No voucher ${cmd.voucherNumber} in the register. Say â€œlist vouchersâ€ first.`); }
      try {
        deleteSavedVoucher(hit.id);
        setAnswer(`Voucher ${hit.voucher_number} deleted from the register.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the voucher.'); }
      return WRITE_OK;
    }
    const { clinic, candidates } = resolveClinicForWrite(cmd.clinicHint) as { clinic?: { id: string; name: string }; candidates?: string[] };
    if (!clinic) {
      return failed(candidates?.length ? `Which clinic â€” ${candidates.join(', ')}?` : 'I could not match that clinic. Tell me the clinic name again.');
    }
    try {
      const date = getTodayStr();
      if (cmd.kind === 'payment') {
        const clinicInvoices = (invoices || []).filter((i) => i.lab_id === clinic.id)
          .map((i) => ({ inv: i, balance: invoiceBalanceDue(i) }))
          .filter((x) => x.balance > 0)
          .sort((a, b) => String(a.inv.created_at).localeCompare(String(b.inv.created_at)));
        let remaining = cmd.amount;
        const allocations: { invoiceId: string; amount: number }[] = [];
        if (cmd.invoiceNumber) {
          const inv = clinicInvoices.find((x) => x.inv.invoice_number === cmd.invoiceNumber);
          if (!inv) { return failed(`No outstanding invoice ${cmd.invoiceNumber} for ${clinic.name}.`); }
          const alloc = Math.min(inv.balance, cmd.amount);
          allocations.push({ invoiceId: inv.inv.id, amount: alloc });
          remaining -= alloc;
        } else {
          for (const { inv, balance } of clinicInvoices) {
            if (remaining <= 0) break;
            const alloc = Math.min(balance, remaining);
            if (alloc > 0) allocations.push({ invoiceId: inv.id, amount: alloc });
            remaining -= alloc;
          }
        }
        const result = recordTransactionV2({
          clinicId: clinic.id, amount: cmd.amount, method: cmd.method, date,
          notes: pendingNote || 'Voice-confirmed payment', allocations, saveRemainingAsAdvance: false, isVerified: false,
        });
        const unapplied = Math.max(0, cmd.amount - allocations.reduce((s, a) => s + a.amount, 0));
        setAnswer(`Payment posted for ${clinic.name}: receipt ${result.receiptNumber}.${unapplied > 0 ? ` Unapplied PKR ${unapplied.toLocaleString()} held on the receipt.` : ''}`);
      } else {
        const result = recordAdvanceDepositV2({
          clinicId: clinic.id, amount: cmd.amount, method: cmd.method, date,
          notes: pendingNote || 'Voice-confirmed advance deposit', isVerified: false,
        });
        setAnswer(`Advance deposit recorded for ${clinic.name}: receipt ${result.receiptNumber}.`);
      }
      setStatus('done');
    } catch (err) {
      return failed(err instanceof Error ? err.message : 'Could not post the transaction.');
    }
    return WRITE_OK;
  };

  const listen = () => {
    if (locked || busy) return;
    // Push-to-tap and Always-On are mutually exclusive â€” stop the poller
    // so the manual clip isn't appended to the still-open speech path.
    stopAlwaysOn();
    // Cloud mic (Groq Whisper) â€” the only speech-input path that works in
    // Tauri/WebView2 (the built-in SpeechRecognition API is not exposed there).
    if (cloudMic) {
      void (async () => {
        setStatus('listening');
        setAnswer('Listeningâ€¦');
        let startTimer: number | null = null;
        try {
          // Watchdog: if the mic doesn't start in time, surface an error.
          startTimer = window.setTimeout(() => {
            setStatus('error');
            setAnswer('Microphone did not start. Try again.');
          }, 4000);
          // Inline: mic â†’ recorder â†’ ready (no external promise chain).
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          window.clearTimeout(startTimer);
          startTimer = null;
          const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
          const recorder = new MediaRecorder(stream, { mimeType: mime });
          const chunks: BlobPart[] = [];
          recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
          const blobPromise = new Promise<Blob>((r) => { recorder.onstop = () => r(new Blob(chunks, { type: mime })); });
          recorder.start();
          const timeout = window.setTimeout(async () => {
            try {
              recorder.stop();
              const blob = await blobPromise;
              setStatus('thinking');
              setAnswer('Transcribingâ€¦');
              const text = await transcribeWithGroq(blob);
              if (text) { setQuery(text); void submit(text); }
              else { setStatus('idle'); setAnswer('I didnâ€™t catch that â€” try again, or type the question.'); }
            } finally { cloudStop.current = null; }
          }, 6000);
          cloudStop.current = () => { window.clearTimeout(timeout); recorder.stop(); stream.getTracks().forEach((t) => t.stop()); };
        } catch (err) {
          const msg = err instanceof Error && err.name === 'NotAllowedError'
            ? 'Microphone access is blocked. Allow microphone for this app in your system settings, then try again.'
            : 'Microphone is unavailable on this device. Type your question â€” the assistant answers it the same way.';
          setStatus('error');
          setAnswer(msg);
        } finally {
          if (startTimer) window.clearTimeout(startTimer);
        }
      })();
      return;
    }

    const rec = getRecognition();
    if (!rec) {
      setStatus('error');
      setAnswer(groqReady
        ? 'Cloud mic failed to start. Check microphone permissions, or type the question.'
        : 'No Groq key saved yet. Paste one in Settings â†’ Jarvis â†’ Groq API key, or type the question.');
      return;
    }
    recRef.current?.stop();
    recRef.current = rec;
    setStatus('listening');
    setAnswer('Listening â€” speak nowâ€¦');
    rec.onresult = (e) => {
      const transcript = Array.from(e.results).map((r) => r[0]?.transcript || '').join(' ').trim();
      if (transcript) { setQuery(transcript); void submit(transcript); }
    };
    rec.onerror = (e) => {
      const code = e?.error || 'unknown';
      const message =
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'Microphone is blocked. Click the padlock in the address bar â†’ Allow for microphone, then try again.'
          : code === 'no-speech'
          ? 'No speech detected. Speak right after the listening icon appears.'
          : code === 'network'
          ? 'The built-in recognizer failed (Chrome/Edge need internet). Enable â€œCloud microphone (Groq)â€ in Settings, or type the question.'
          : `Speech recognition failed (${code}). Try â€œCloud microphone (Groq)â€ in Settings, or type the question.`;
      setStatus('error');
      setAnswer(message);
    };
    rec.onend = () => { if (status === 'listening') setStatus('idle'); };
    try { rec.start(); window.setTimeout(() => rec.stop(), 8000); } catch { setStatus('error'); }
  };

  useEffect(() => {
    if (!voiceEnabled || !user) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') { e.preventDefault(); toggle(); }
      if (e.key === 'Escape' && open) close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [voiceEnabled, user, open, locked]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (!voiceEnabled) cancelSpeech(); }, [voiceEnabled]);
  useEffect(() => {
    if (!voiceEnabled) { setOnline(true); return; }
    let alive = true;
    // Probe once on mount; if offline, retry every 5s until we come back.
    let isOnline = true;
    const check = async () => {
      const ok = await probeGroq();
      isOnline = ok;
      if (alive) setOnline(ok);
    };
    void check();
    const timer = window.setInterval(() => { if (!isOnline) void check(); }, 5000);
    const onOnline = () => { isOnline = true; void check(); };
    const onOffline = () => { isOnline = false; setOnline(false); cancelSpeech(); setOpen(false); };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [voiceEnabled]);

  /* Always-on mode: armed while Always Listen is on and the orb is open. */
  const alwaysOnActive = !!userPreferences?.voice_always_listen && !!cloudMic && !locked;
  /* Always-on mode: arm the VAD poller while the orb is open + toggle on. */
  useEffect(() => {
    if (open && userPreferences?.voice_always_listen) {
      if (cloudMic) startAlwaysOn();
      else {
        stopAlwaysOn();
        setStatus('idle');
        setAnswer('Always-on needs Groq: save a key in Settings â†’ Jarvis, or pause Always Listen.');
      }
    } else {
      stopAlwaysOn();
    }
    return stopAlwaysOn;
  }, [open, userPreferences?.voice_always_listen, cloudMic, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  /* A "listening" *speech capture* pulse beats faster; the always-on beat
     is steady â€” the visual says "already listening" vs "listening now". */
  const orbState: VoiceOrbState =
    locked ? 'locked' : status === 'listening' ? 'listening' : alwaysOnActive ? 'always_on' : status === 'thinking' ? 'thinking' : 'idle';
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  /* Console props: the current screen as a readable label, the redacted memory
     cards, and the same TTS call the compact panel uses. */
  const viewLabel = useMemo(
    () => (currentView || 'dashboard').replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    [currentView],
  );
  const memoryCards = useMemo(
    () => listMemories().slice(0, 8),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [memoryCount, turns.length],
  );
  const speakAnswer = (text: string) => speak(text, {
    rate: userPreferences?.voice_tts_rate, voiceUri: userPreferences?.voice_tts_voice_uri,
    locale: userPreferences?.voice_locale || 'en-PK',
    allowClinicalDetail: !!userPreferences?.voice_read_clinical_detail,
  });

  if (!voiceEnabled || !user || !online) return null;

  return (
    <aside aria-label="Voice assistant" className="no-print pointer-events-none fixed bottom-24 right-4 sm:right-6 z-[90] flex flex-col items-end gap-2">
      {/* The orb is the single entry point; breathing idle â†’ ring pulse while listening/thinking. */}
      <VoiceOrb
        state={orbState}
        locked={locked}
        onClick={toggle}
      />


      {open && !expanded && (
        <div className="pointer-events-auto w-80 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xl">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Jarvis {expanded ? 'â€” dedicated panel' : ''}</span>
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => setExpanded(true)} aria-label="Open dedicated panel" title="Full-screen console" className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                <Maximize2 className="h-4 w-4" />
              </button>
              <button type="button" onClick={close} aria-label="Close voice assistant" className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>
            </div>
          </div>
          <div className="mt-3 min-h-[64px] whitespace-pre-wrap rounded-xl border border-slate-100 bg-slate-50 p-2.5 text-xs text-slate-700" role="status" aria-live="polite">
            {busy ? 'Thinkingâ€¦' : answer || 'Ask Jarvis â€” balances, statements, payments, navigation â€” or just talk.'}
          </div>

          {!busy && choices.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {choices.map((choice) => (
                <button key={choice} type="button" onClick={() => void submit(choice)} className="rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-800 hover:bg-indigo-100">{choice}</button>
              ))}
            </div>
          )}

          {(pending || pendingDraft) && (
            <div className={`mt-2 rounded-xl border p-2.5 text-xs ${pendingRisk === 'destructive' ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
              <div className="flex items-center gap-1.5 font-bold"><CheckCircle2 className="h-4 w-4" />{pendingRisk === 'destructive' ? 'Destructive action â€” cannot be undone' : 'Confirm this change'}</div>
              <p className="mt-1.5">{answer}</p>
              {pendingRisk === 'destructive' ? (
                <>
                  <p className="mt-1 text-[10px] font-semibold text-rose-600">Say â€œ{expectTyped}â€ to confirm this cannot be undone. Or type it above.</p>
                  {expectTyped && (
                    <div className="mt-1 flex items-center gap-1 px-2 py-1 rounded bg-rose-50 text-[10px] font-semibold text-rose-900">
                      <Mic className="h-3 w-3" /> Spoken: â€œ{expectTyped}â€
                    </div>
                  )}
                </>
              ) : (
                <p className="mt-1 text-[10px] font-semibold text-amber-700">Say â€œconfirmâ€, press Confirm, or say something else to change it.</p>
              )}
              <div className="mt-2 flex gap-2">
                {pendingRisk === 'destructive' ? (
                  <>
                    <input
                      type="text"
                      value={typedConfirm}
                      onChange={(e) => setTypedConfirm(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
                      placeholder={`Type â€œ${expectTyped}â€`}
                      aria-label="Type to confirm"
                      className="min-w-0 flex-1 rounded-lg border border-amber-300 bg-white px-2.5 py-2 text-xs font-bold text-rose-900"
                    />
                    <button type="button" onClick={() => void submit()} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700">Confirm destructive</button>
                    <button type="button" onClick={cancelPending} className="flex-1 rounded-lg border border-amber-300 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100">Cancel</button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => void submit('confirm')} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800">Confirm</button>
                    <button type="button" onClick={cancelPending} className="flex-1 rounded-lg border border-amber-300 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100">Cancel</button>
                  </>
                )}
              </div>
            </div>
          )}

          <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Ask Jarvis or typeâ€¦"
              className="min-w-0 flex-1 rounded-lg border border-slate-200 px-2.5 py-2 text-xs"
              aria-label="Ask Jarvis"
            />
            <button type="button" onClick={listen} aria-label="Listen" title="Listen" className="ds-tap rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-100"><AudioLines className="h-4 w-4" /></button>
            <button type="submit" disabled={busy} aria-label="Ask" className="ds-tap rounded-lg bg-indigo-600 p-2 text-white hover:bg-indigo-700 disabled:opacity-50"><SendHorizonal className="h-4 w-4" /></button>
          </form>
          <p className="mt-2 text-[10px] text-slate-400">Mic: {alwaysOnActive ? 'Always listening (VAD + Groq Whisper).' : cloudMic ? 'Groq Whisper cloud transcription (audio goes to Groq).' : 'No cloud mic â€” save a Groq API key in Settings â†’ Jarvis, or type the question.'} {groqReady ? 'Groq routing ON.' : 'Groq routing off â€” offline answers.'}</p>
        </div>
      )}

      {/* Full screen: a live core beside a masonry feed of what was asked, what
          came back, and what is waiting for a decision. Same `submit`, same
          gates — only the surface changes. */}
      {open && expanded && (
        <VoiceStudio
          status={status}
          busy={busy}
          answer={answer}
          query={query}
          contextLabel={viewLabel}
          turns={turns}
          memories={memoryCards}
          alwaysOn={alwaysOnActive}
          cloudMic={cloudMic}
          groqReady={groqReady}
          locked={locked}
          hasPending={!!pending}
          pendingRisk={pendingRisk}
          expectTyped={expectTyped}
          typedConfirm={typedConfirm}
          choices={choices}
          onChoice={(choice: string) => void submit(choice)}
          onQueryChange={setQuery}
          onSubmit={(raw?: string) => void submit(raw)}
          onListen={listen}
          onSpeak={speakAnswer}
          onTypedConfirm={setTypedConfirm}
          onCancel={cancelPending}
          onClearMemories={() => { clearMemories(); setMemoryCount(0); }}
          onCollapse={() => setExpanded(false)}
          onClose={close}
        />
      )}
    </aside>
  );
};
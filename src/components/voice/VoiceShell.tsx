import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VoiceOrb, type VoiceOrbState } from './VoiceOrb';
import { VoiceStudio, type VoiceTurn } from './VoiceStudio';
import { VOICE_TOOLS, type VoiceToolContext } from '../../services/voiceRegistry';
import { newTraceId } from '../../services/voiceSession';
import { listMemories, clearMemories } from '../../services/voiceMemory';
import { X, SendHorizonal, AudioLines, CheckCircle2, Maximize2 } from 'lucide-react';
import {
  useAppAudit, useAppAuth, useAppBilling, useAppCases, useAppLabs,
  useAppActions, useAppSettings, useAppUi,
} from '../../context/AppContext';
import { moduleForView, isViewProtected, isModuleUnlocked } from '../../services/moduleSecurity';
import { speak, cancelSpeech } from '../../services/voiceUtterance';
import { askAssistant } from '../../services/voiceAssistant';
import { probeAssistantTransport } from '../../services/voiceGate';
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
import { enqueueApproval, needsApproval, settleApproval, subscribeConfirmation, takeConfirmation } from '../../services/voiceApprovals';
import { addWatchRule, describeWatchRule, removeWatchRule } from '../../services/jarvisWatch';
import { rememberAppliedWrite } from '../../services/voiceUndo';
import { selectCasesToAutoArchive } from '../../context/hooks/autoArchive';
import { getTodayStr } from '../../utils/dateUtils';
import { invoiceBalanceDue } from '../../services/financeDomain';
import { fillJarvisForm, type JarvisFormData } from '../../services/jarvisForms';
import { switchTheme, unwrapUntrustedData } from '../../services/voiceTools';
import { applyPatch } from '../../services/updateInstaller';

type ShellStatus = 'idle' | 'listening' | 'thinking' | 'typing' | 'locked' | 'error' | 'done';
/** Where a submission came from: typed input, the token box/button, or speech. */
type SubmitOrigin = 'typed' | 'voice' | 'button';
/** One gated action waiting behind the card on screen (same shape the planner returns). */
type PendingGate = { summary: string; pending: WriteCommand; risk: 'write' | 'destructive' };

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

const VoiceShellInner: React.FC = () => {
  const { user } = useAppAuth();
  const { userPreferences } = useAppSettings();
  const { cases, qcInspections, caseNotes, caseAttachments, templates } = useAppCases();
  const { invoices, advancePayments, accountAdjustments, allPayments, reconciliationItems, savedVouchers } = useAppBilling();
  const { labs, caseTypes, labContacts, labAddresses, pricingOverrides, doctorPreferences } = useAppLabs();
  const { auditEvents } = useAppAudit();
  const { addLabContact, addLabAddress, addPricingOverride, addCase, applyAdvanceCreditV2, bulkMarkPaid, recordTransactionV2, recordAdvanceDepositV2, addLab, updateLab, updateCase, addCaseNote, recordQcCase, archiveCase, restoreCase, deleteCasePermanently, saveAsTemplate, deleteCaseNote, deleteCaseAttachment, deleteLab, deleteLabContact, deleteLabAddress, deletePricingOverride, setDoctorPreferredLab, addCaseType, updateCaseType, deleteCaseType, recordAccountAdjustment, deleteAccountAdjustment, deletePaymentV2, updatePaymentAmountV2, deleteInvoice, issueCreditNoteV2, reconcileItemV2, flagReconciliationExceptionV2, saveVoucherToSystem, deleteSavedVoucher } = useAppActions();
  const { currentView, setCurrentView } = useAppUi();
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
  /* Synchronous mirrors of the pending state. A gate reads and clears these
     before its first await, so a second submission in the same tick can never
     execute the same command twice. */
  const pendingRef = useRef<WriteCommand | null>(null);
  const pendingDraftRef = useRef<VoiceDraft | null>(null);
  /* A turn can propose several gated actions. The card shows one at a time;
     this holds the rest, drained in order as each gate resolves. */
  const pendingQueueRef = useRef<PendingGate[]>([]);
  /* Which draft summary was actually on screen: a plan is never applied from
     a hidden card. */
  const draftCardShown = useRef<string | null>(null);
  /* Re-entrancy latch: held from the first line of submit() until every
     branch (including the awaited write) has finished. React state alone
     updates too late to guard two transcripts in one tick. */
  const submitLatch = useRef(false);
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
  /* The session lock is LockScreen's state; it reaches this shell as a
     same-document event. The sessionStorage flag is the reload-safe truth. */
  const [sessionLocked, setSessionLocked] = useState<boolean>(() => {
    try { return sessionStorage.getItem('dsw_locked') === '1'; } catch { return false; }
  });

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
     configured — it uses fetch + getUserMedia + MediaRecorder, no
     SpeechRecognition API needed. The built-in Chrome/Edge recognizer does not
     exist in WebView2, so cloud mic is the only reliable speech-input path on
     desktop. */
  const cloudMic = groqReady && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

  /* ── Always-On Mic (VAD + Groq Whisper) ───────────────────────────────
      While the orb is open and Always Listen is enabled, a poller watches
      the microphone RMS. When speech starts it begins a Groq Whisper capture;
      when speech ends it transcribes and submits. Submission goes through
      `submit()` so every gate (amber writes, typed-token destructive) still
      applies exactly as in push-to-talk. */
  const vadRef = useRef<{ stream: MediaStream; ctx: AudioContext; timer: number } | null>(null);
  /* The clip the VAD is recording right now, so the lock (or close) can stop
     the recorder itself, not just the microphone stream feeding it. */
  const vadHandleRef = useRef<RecordingHandle | null>(null);
  /* Generation of the VAD session. stopAlwaysOn bumps it, so an in-flight poll
     from a replaced session sees a stale id and dies instead of re-arming a
     second 300 ms loop on the new vadRef. */
  const vadSession = useRef(0);
  const busyRef = useRef(busy); busyRef.current = busy;
  /* Read inside async mic acquisition: the lock may arrive while getUserMedia
     is still resolving, and that stream must not be armed afterwards. */
  const sessionLockedRef = useRef(sessionLocked); sessionLockedRef.current = sessionLocked;
  /* Assigned lazily in startAlwaysOn: it runs from the effect, by which time
     `submit` below is initialized. */
  const submitRef = useRef<((raw?: string, origin?: SubmitOrigin) => Promise<void>) | null>(null);
  const SPEECH_START_RMS = 0.045;
  const SPEECH_END_RMS = 0.012;

  const stopAlwaysOn = () => {
    vadSession.current += 1;
    const v = vadRef.current;
    vadRef.current = null;
    if (v) {
      window.clearTimeout(v.timer);
      v.stream.getTracks().forEach((t) => t.stop());
      void v.ctx.close();
    }
    /* A clip already being recorded is stopped too: killing the stream alone
       leaves the recorder's promise open. The blob is discarded on purpose -
       a capture cut by a lock is not something to transcribe or submit. */
    const handle = vadHandleRef.current;
    vadHandleRef.current = null;
    if (handle) void handle.stop().catch(() => { /* discarded */ });
  };

  const startAlwaysOn = () => {
    if (!cloudMic) return;
    const session = ++vadSession.current;
    void (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (session !== vadSession.current) {
          /* The shell closed (or the poller was replaced) while the mic was
             being acquired: release it instead of arming a dead session. */
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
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
          if (session !== vadSession.current) return;
          if (!analyser) return;
          if (!busyRef.current) {
            analyser.getFloatTimeDomainData(samples);
            let sumSq = 0;
            for (let i = 0; i < samples.length; i++) { sumSq += samples[i] * samples[i]; }
            const rms = Math.sqrt(sumSq / samples.length);
            if (rms > SPEECH_START_RMS && !recording) {
              recording = true;
              setStatus('listening');
              setAnswer('Speak now — transcribing…');
              try {
                handle = await recordClip();
                if (session !== vadSession.current) {
                  /* The lock (or close) arrived while the recorder was
                     starting: release it instead of leaving it running. */
                  const stale = handle;
                  handle = null;
                  void stale.stop().catch(() => { /* discarded */ });
                  return;
                }
                vadHandleRef.current = handle;
              } catch {
                recording = false;
                setStatus('idle');
                setAnswer('Microphone busy or unavailable — type your question instead.');
              }
            } else if (rms < SPEECH_END_RMS && recording) {
              recording = false;
              const done = handle;
              handle = null;
              vadHandleRef.current = null;
              setStatus('idle');
              setAnswer('Listening (always-on)');
              void done?.stop()
                .then((blob: Blob) => transcribeWithGroq(blob))
                .then((text: string | null) => {
                  if (text) {
                    setQuery(text);
                    if (submitRef.current) void submitRef.current(text, 'voice');
                  } else {
                    setAnswer('I didn’t catch that — try again, or type the question.');
                  }
                })
                .catch(() => { /* ignore */ });
            }
          }
          if (session === vadSession.current && vadRef.current) {
            vadRef.current.timer = window.setTimeout(poll, 500);
          }
        };

        const timer = window.setTimeout(poll, 500);
        vadRef.current = { stream, ctx, timer };
        void ctx.resume();
      } catch (err) {
        if (session !== vadSession.current) return;
        stopAlwaysOn();
        setStatus('error');
        setAnswer(err instanceof Error && err.name === 'NotAllowedError'
          ? 'Microphone access is blocked. Allow microphone for this app in your system settings, then try again.'
          : 'Always-on mic unavailable — type your questions instead.');
      }
    })();
  };
  /* UX only: do not offer the orb on a view that is currently behind a module
     password. The enforcement is per tool in voiceRegistry's access guard, so
     an orb opened elsewhere (Settings) cannot read a locked module either. */
  const locked = useMemo(() => {
    const id = moduleForView(currentView);
    if (!id) return false;
    return isViewProtected(id, currentView) && !isModuleUnlocked(id);
  }, [currentView]);

  /* Every patient name in context, fed to the TTS sink so a name that slips
     through tool text is still masked before it is spoken (J-10). The
     clinic-context snapshot is built from these same cases. */
  const patientNamesForSpeech = useMemo(
    () => [...new Set((cases || [])
      .map((c) => String(c.patient_name || '').trim())
      .filter((name) => name.length >= 2))],
    [cases],
  );

  const close = () => { stopAlwaysOn(); setOpen(false); setExpanded(false); setStatus('idle'); cancelSpeech(); recRef.current?.stop(); cloudStop.current?.(); cloudStop.current = null; };

  /* One line per exchange, kept for the console feed (and only there). */
  const noteTurn = (question: string, reply: string, toolId?: string, awaitingGate = false) => {
    setTurns((prev) => [
      { id: `${Date.now()}-${prev.length}`, question, answer: reply, toolId, at: new Date().toISOString(), pending: awaitingGate },
      ...prev,
    ].slice(0, 24));
  };
  const dropPendingTurns = () => setTurns((prev) => prev.filter((t) => !t.pending));
  const toggle = useCallback(() => {
    if (locked || sessionLocked) {
      setStatus('locked');
      setAnswer(sessionLocked ? 'The session is locked.' : 'This module is locked.');
      return;
    }
    setOpen((v) => { const next = !v; if (next) setStatus('idle'); return next; });
  }, [locked, sessionLocked]);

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
    /* The write's own receipt/result, when it ran: the audit says what happened,
       not just what was asked for. */
    afterOverride?: unknown,
  ) => {
    const { before, after } = cmd
      ? jarvisAuditChange(cmd, {
          cases, labs, invoices, advances: advancePayments,
          payments: allPayments, adjustments: accountAdjustments,
        })
      : { before: null, after: null };
    const recordedAfter = afterOverride ?? after;
    recordJarvisAction({
      userId: user?.id ?? null, action, target, before, after: recordedAfter, risk, confirmed,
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
        after: recordedAfter,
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

  /* What a voice payment would allocate right now: the named invoice, or the
     oldest open invoices first. Shared by the gate text and the write so the
     remainder the operator is warned about is the remainder that gets posted. */
  const planPaymentAllocations = (cmd: WriteCommand, clinicId: string) => {
    const openInvoices = (invoices || [])
      .filter((i) => i.lab_id === clinicId)
      .map((i) => ({ inv: i, balance: invoiceBalanceDue(i) }))
      .filter((x) => x.balance > 0)
      .sort((a, b) => String(a.inv.created_at).localeCompare(String(b.inv.created_at)));
    let remaining = cmd.amount;
    const allocations: { invoiceId: string; amount: number }[] = [];
    if (cmd.invoiceNumber) {
      const hit = openInvoices.find((x) => x.inv.invoice_number === cmd.invoiceNumber);
      if (!hit) return { allocations, unapplied: Math.max(0, cmd.amount), missingInvoice: true };
      const alloc = Math.min(hit.balance, cmd.amount);
      allocations.push({ invoiceId: hit.inv.id, amount: alloc });
      remaining -= alloc;
    } else {
      for (const { inv, balance } of openInvoices) {
        if (remaining <= 0) break;
        const alloc = Math.min(balance, remaining);
        if (alloc > 0) allocations.push({ invoiceId: inv.id, amount: alloc });
        remaining -= alloc;
      }
    }
    return { allocations, unapplied: Math.max(0, remaining), missingInvoice: false };
  };

  /* Every write parks in a gate before it commits — the shell never applies a
     change the operator has not seen. Non-destructive writes take the amber
     confirmation (spoken or typed "confirm"); destructive actions take the red
     typed-token gate, where spoken confirmation is deliberately not accepted.
     The audit entry is recorded as unconfirmed here and only flips to
     `confirmed: true` when the gate is actually passed. */
  const queueWrite = (cmd: WriteCommand, note: string, risk: 'write' | 'destructive', rest: PendingGate[] = []) => {
    /* Tool text arrives delimited as untrusted data for the planner; the
       operator sees the same words without the machine wrapper. */
    const shownNote = unwrapUntrustedData(note);
    auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, risk, false);
    pendingRef.current = cmd;
    pendingDraftRef.current = null;
    pendingQueueRef.current = rest;
    /* A token belongs to one command: parking a new one must not leave the
       old token in the box where it could authorize this one. */
    setTypedConfirm('');
    setPending(cmd);
    setPendingRisk(risk);
    setPendingNote(shownNote);
    setStatus('done');
    if (risk === 'destructive') {
      const want = cmd.kind === 'purgeCase' ? `PURGE ${cmd.caseNumber}` : `DELETE ${cmd.caseNumber}`;
      setExpectTyped(want);
      setAnswer(`DESTRUCTIVE — type “${want}” to confirm. This cannot be undone.`);
      return;
    }
    setExpectTyped(null);
    /* A payment that would leave cash unapplied keeps it as clinic advance
       credit (the journal already credits CUSTOMER_ADVANCES for it). Say so
       here, before the operator confirms, instead of after the money posted. */
    const planned = cmd.kind === 'payment'
      ? (() => {
          const clinic = findLabByHint(labs || [], cmd.clinicHint);
          return clinic ? planPaymentAllocations(cmd, clinic.id) : null;
        })()
      : null;
    setAnswer(planned && !planned.missingInvoice && planned.unapplied > 0
      ? `${shownNote} PKR ${planned.unapplied.toLocaleString()} is not applied to any invoice and will be kept as clinic advance credit.`
      : shownNote);
  };

  /** A plan is one card: every step listed, confirmed once, applied in order. */
  const queueDraft = (draft: VoiceDraft) => {
    for (const step of draft.steps) {
      auditAiAction(step.pending.kind, step.pending.caseNumber || step.pending.clinicHint || null, step.pending, 'write', false);
    }
    pendingRef.current = null;
    pendingDraftRef.current = draft;
    pendingQueueRef.current = [];
    setPending(null);
    setExpectTyped(null);
    setTypedConfirm('');
    setPendingDraft(draft);
    setPendingRisk('write');
    setPendingNote(draft.summary);
    setStatus('done');
    setAnswer(draft.summary);
  };

  /** Put the next queued action on the card. False when the plan is done. */
  const drainQueue = (): boolean => {
    const [next, ...rest] = pendingQueueRef.current;
    if (!next) return false;
    pendingQueueRef.current = rest;
    queueWriteRef.current(next.pending, next.summary, next.risk, rest);
    return true;
  };

  /** What a successful write replaced, so "undo that" can propose the inverse. */
  const noteApplied = (cmd: WriteCommand) => {
    rememberAppliedWrite(cmd, jarvisChangeBefore(cmd, { cases, labs }));
    /* A proposal that came back from the approval queue is done now. A
       cancelled gate never reaches here, so it stays queued (J-24). */
    settleApproval(cmd);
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

  const submit = async (raw?: string, origin: SubmitOrigin = 'typed') => {
    const text = (raw ?? query).trim();
    /* A locked session is not listening: a transcript that finished after the
       lock (or a stale recognizer callback) must not open an answer or a gate. */
    if (sessionLockedRef.current) return;
    if (!text || busy || submitLatch.current) return;
    submitLatch.current = true;
    try {
      await submitTurn(text, origin);
    } finally {
      submitLatch.current = false;
    }
  };

  /** One submission, with the gate branches. Runs only under submit's latch. */
  const submitTurn = async (text: string, origin: SubmitOrigin) => {
    /* A confirmation answers the card already open: it keeps that request's
       trace id so the approved row joins the proposed one. Only a fresh
       sentence mints a new id. */
    if (!pendingRef.current && !pendingDraftRef.current) turnTrace.current = newTraceId();
    setChoices([]);
    /* Destructive confirmation. The token is satisfied only by text
       explicitly submitted in this call, and never by speech: an always-on
       mic must not be able to authorize an irreversible delete. */
    if (pendingRef.current && pendingRisk === 'destructive') {
      const cmd = pendingRef.current;
      const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();
      const want = norm(expectTyped || '');
      const submitted = norm(text);
      /* "Cancel" closes the red gate; it can never be a token (the token is
         DELETE/PURGE plus a case number). */
      if (GATE_NO.test(text.trim())) {
        cancelGate();
        return;
      }
      if (origin !== 'voice' && want && submitted === want) {
        pendingRef.current = null;
        setPending(null);
        setPendingNote('');
        dropPendingTurns();
        setExpectTyped(null);
        setTypedConfirm('');
        setBusy(true);
        try {
          /* The token is approval, not evidence: the audit row is written once
             the write has run, and says FAILED when it did not apply. */
          const outcome = await executeWrite(cmd);
          auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, 'destructive', true,
            outcome.ok ? 'applied' : 'failed', outcome.error, outcome.after);
          if (outcome.ok) noteApplied(cmd);
          if (drainQueue()) return;
        } finally {
          setBusy(false);
        }
        return;
      }
      setStatus('typing');
      setAnswer(origin === 'voice'
        ? `Destructive actions cannot be confirmed by voice. Type “${expectTyped}” in the confirmation box.`
        : `Type “${expectTyped}” to confirm — this cannot be undone.`);
      return;
    }
    /* Amber confirmation for writes — spoken or typed "confirm" is enough,
       per the project's confirmation contract. Anything else is treated as a
       fresh command, so the operator can just say the corrected thing. */
    if (pendingRef.current && pendingRisk === 'write') {
      const cmd = pendingRef.current;
      if (GATE_NO.test(text.trim())) {
        cancelGate();
        return;
      }
      if (GATE_YES.test(text.trim())) {
        pendingRef.current = null;
        setPending(null);
        setPendingNote('');
        dropPendingTurns();
        setStatus('thinking');
        setBusy(true);
        try {
          const outcome = await executeWrite(cmd);
          auditAiAction(cmd.kind, cmd.caseNumber || cmd.clinicHint || null, cmd, 'write', true,
            outcome.ok ? 'applied' : 'failed', outcome.error, outcome.after);
          if (outcome.ok) noteApplied(cmd);
          if (drainQueue()) return;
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
      if (needsApproval(cmd, pendingRisk)) {
        enqueueApproval({ summary: pendingNote, risk: pendingRisk, cmd });
      }
      pendingQueueRef.current = [];
      revisionRef.current = pendingNote;
      cancelPending();
      /* fall through — the new sentence goes to the agentic loop below */
    }
    /* A plan is confirmed once. Each step runs in order and reports its own
       outcome; a failure stops the rest, because later steps may lean on the
       earlier ones. */
    if (pendingDraftRef.current) {
      const draft = pendingDraftRef.current;
      if (GATE_NO.test(text.trim())) {
        cancelPending();
        setStatus('idle');
        setAnswer('Cancelled — nothing was changed.');
        return;
      }
      if (GATE_YES.test(text.trim())) {
        /* The plan was listed on a card: if that card is not what the
           operator is looking at, "confirm" must not apply it blind. */
        if (draftCardShown.current !== draft.summary) {
          setStatus('typing');
          setAnswer(`Review the plan before confirming: ${draft.summary}`);
          return;
        }
        pendingDraftRef.current = null;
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
      revisionRef.current = draft.summary;
      cancelPending();
      /* fall through — the new sentence goes to the agentic loop below */
    }

    /* Everything — reads, writes, navigation — goes through the agentic loop
       (Groq tool calling) below. No fixed-phrase routing, no slot interviews. */
    setBusy(true);
    setAnswer('');
    try {
      setStatus('thinking');
      const result = await askAssistant(text, toolCtx(), revisionRef.current);
      /* The planner mints the id the loop ran under; adopt it so every row
         this turn writes (proposal, gate, applied) shares one trace. */
      turnTrace.current = result.traceId || turnTrace.current;
      /* Tool text is delimited as untrusted data for the planner; the operator
         and the speech channel get it without the machine wrapper. */
      const shownText = unwrapUntrustedData(result.text || '');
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
      /* Every write parks in a gate: red typed-token for destructive actions,
         amber confirmation for everything else. Nothing commits on the AI's
         say-so alone, and the audit line stays unconfirmed until it does.
         pendingQueue lists the whole turn with the lead first; the lead is
         already on the card, so only what follows it is armed. */
      if (result.pendingWrite) {
        const gateRisk = result.risk === 'destructive' ? 'destructive' : 'write';
        const rest = (result.pendingQueue ?? []).slice(1);
        queueWrite(result.pendingWrite, result.text || text, gateRisk, rest);
        noteTurn(text, shownText || text, result.pendingWrite.kind, true);
        setBusy(false);
        return;
      }
      // The registry tool id is the honest "what" for a read; the view is where it happened.
      auditAiAction(result.toolId ?? 'read', currentView, null, 'read', true);
      setAnswer(shownText);
      setChoices(result.choices ?? []);
      noteTurn(text, shownText, result.toolId);
      setMemoryCount(listMemories().length);
      setStatus('done');
      speak(shownText, {
        rate: userPreferences?.voice_tts_rate, voiceUri: userPreferences?.voice_tts_voice_uri,
        locale: userPreferences?.voice_locale || 'en-PK',
        allowClinicalDetail: !!userPreferences?.voice_read_clinical_detail,
        patientNames: patientNamesForSpeech,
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
        const briefingText = unwrapUntrustedData(res.text);
        setAnswer(briefingText);
        setStatus('done');
        noteTurn('Morning briefing', briefingText, 'briefing');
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
    pendingRef.current = null;
    pendingDraftRef.current = null;
    pendingQueueRef.current = [];
    setPending(null);
    setPendingDraft(null);
    setPendingNote('');
    setExpectTyped(null);
    setTypedConfirm('');
  }, [user?.id]);

  /* A plan may only be applied from a card that was actually on screen. Both
     surfaces render it while the panel is open (the compact card, or the
     Studio's confirmation card), so this tracks which draft summary that was. */
  useEffect(() => {
    draftCardShown.current = open && pendingDraft ? pendingDraft.summary : null;
  }, [open, pendingDraft]);

  const resolveClinicForWrite = (hint: string) => {
    const clinic = findLabByHint(labs || [], hint);
    if (!clinic) return { candidates: (labs || []).filter((l) => l.name.toLowerCase().includes(hint.toLowerCase())).map((l) => l.name).slice(0, 4) };
    return { clinic: { id: clinic.id, name: clinic.name } };
  };

  const deny = (action: string) => {
    if (!user) return 'Sign in required.';
    return can(user, action) ? null : `Requires the “${action}” permission.`;
  };

  const cancelPending = () => {
    pendingRef.current = null;
    pendingDraftRef.current = null;
    dropPendingTurns();
    setPendingDraft(null);
    setPending(null);
    setPendingNote('');
    setExpectTyped(null);
    setTypedConfirm('');
    setStatus('idle');
    setAnswer('');
    cancelSpeech();
  };

  /** Cancel the card on screen. A multi-action plan continues with its next
      step; with nothing queued this is the ordinary "nothing changed". */
  const cancelGate = () => {
    cancelPending();
    if (drainQueue()) return;
    setStatus('idle');
    setAnswer('Cancelled — nothing was changed.');
  };
  const findCaseByNumber = (num: string): DentalCase | null => (cases || []).find((c) => c.case_number === num) || null;

  /* What a write actually did. The gates log from this instead of from the
     approval, so a write a permission check refused, a lookup missed or the
     repo threw on cannot read as applied. `after` is the domain receipt when
     the write has one (payments, advances, adjustments), so the audit row can
     record what changed instead of the command that was proposed. */
  type WriteResult = { ok: boolean; error: string | null; after?: unknown };
  const WRITE_OK: WriteResult = { ok: true, error: null };
  /** Report a write that did not go through, and hand the reason to the gate. */
  const failed = (message: string): WriteResult => {
    setStatus('error');
    setAnswer(message);
    return { ok: false, error: message };
  };

  const executeWrite = (cmd: WriteCommand): WriteResult => {
    if (!cmd) return WRITE_OK;
    if (cmd.kind === 'fillForm') {
      const target = cmd.formTarget || '';
      if (!target) return failed('No form was named to fill.');
      const ok = fillJarvisForm(target, (cmd.formData || {}) as JarvisFormData);
      if (!ok) return failed(`No form named “${target}” is open. Open it first, then ask again.`);
      setAnswer(`Filled ${target}. Review the fields and press save yourself — nothing is committed.`);
      setStatus('done'); setPending(null); setPendingNote('');
      return WRITE_OK;
    }
    if (cmd.kind === 'themeSwitch') {
      const message = switchTheme(cmd.themeMode || 'system');
      setAnswer(message);
      setStatus('done'); setPending(null); setPendingNote('');
      return WRITE_OK;
    }
    if (cmd.kind === 'applyPatch') {
      setAnswer('Applying the hot patch…');
      setStatus('done'); setPending(null); setPendingNote('');
      void applyPatch().then((after) => {
        setAnswer(after.state === 'patched'
          ? 'Hot patch applied — the app is reloading.'
          : after.state === 'patch_applying'
            ? 'Hot patch applying — the app reloads when it is done.'
            : 'The hot patch was not applied. Open Settings → Updates to retry.');
      }).catch(() => setAnswer('The hot patch failed. Open Settings → Updates to retry.'));
      return WRITE_OK;
    }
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
        setAnswer(`Clinic “${created.name}” created. Open Settings or the directory to add doctor, phone and pricing.`);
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
        setAnswer(`Case ${cmd.caseNumber} updated — ${parts}.`);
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
        setAnswer(`Priority of ${cmd.caseNumber} set to “${cmd.priority}”.`);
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
      setAnswer(`Moved ${moved.length} case(s) to “${cmd.targetStatus}”${missing.length ? ` — not found: ${missing.join(', ')}` : ''}.`);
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
        setAnswer(`Template “${cmd.templateName}” saved from ${cmd.caseNumber}.`);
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
        setAnswer(`Case ${cmd.caseNumber} purged — case, notes, attachments and QC data removed.`);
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
      if (!due.length) { return failed('Nothing to archive now — no delivered case is more than 30 days past delivery.'); }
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
      if (target.status !== 'delivered') { return failed(`Case ${cmd.caseNumber} is "${target.status}" — archive works on delivered cases only.`); }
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
        setAnswer(`Case created for ${cmd.patientName} at ${clinic.name} — ${ct.name}, PKR ${cmd.amount.toLocaleString()}. Case number: ${created.case_number}.`);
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
          setAnswer(`Contact “${cmd.contactName}” added to ${chosen.name}${cmd.isPrimary ? ' as primary' : ''}.`);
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
        if (!ok) return failed(`Could not apply — the wallet balance or the invoice balance may have changed.`);
        setAnswer(`Advance of PKR ${cmd.amount.toLocaleString()} applied to ${inv.invoice_number} — receipt issued.`);
        setStatus('done'); setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not apply the advance.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'markPaid' && cmd.invoiceNumbers?.length) {
      if (user && !canPost(user, 'payment:bulk')) { return failed('Requires the “bulk settle” permission.'); }
      const nums = new Set(cmd.invoiceNumbers.map((n) => n.toUpperCase()));
      const ids = (invoices || []).filter((i) => nums.has(i.invoice_number.toUpperCase())).map((i) => i.id);
      if (!ids.length) { return failed('No matching invoices remained.'); }
      try {
        bulkMarkPaid(ids);
        setAnswer(`${ids.length} invoice${ids.length > 1 ? 's' : ''} marked paid — payments journalled for PKR ${cmd.amount.toLocaleString()}.`);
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
        setAnswer('Notification configuration saved — sweeps will use the new cadence.');
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save notification config.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'closeMonth' && cmd.month && cmd.labId) {
      const blocked = deny('billing:close');
      if (blocked) { return failed(blocked); }
      try {
        closeMonth({ invoices: invoices || [], advancePayments: advancePayments || [], accountAdjustments: accountAdjustments || [], labs: labs || [], user, month: cmd.month, labId: cmd.labId, labName: cmd.labName, actor: user?.name || 'System' });
        setAnswer(`${cmd.month} closed for ${cmd.labName}. Nothing locks — corrections can re-close.`);
        setStatus('done');
        setPending(null);      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not close the month.'); }
      return WRITE_OK;
    }
    /* ── Case management extras ───────────────────────────────────────── */
    if (cmd.kind === 'deleteCaseNote' && cmd.caseNumber && cmd.noteText) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      const notes = target ? (caseNotes?.[target.id] || []) : [];
      const lower = cmd.noteText.toLowerCase();
      const hit = notes.find((n) => String(n.note_text || '').toLowerCase().includes(lower));
      if (!target || !hit) { return failed(`No note matching “${cmd.noteText.slice(0, 50)}” on ${cmd.caseNumber}.`); }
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
      if (!target || !hit) { return failed(`No attachment matching “${cmd.fileName}” on ${cmd.caseNumber}.`); }
      try {
        deleteCaseAttachment(target.id, hit.id);
        setAnswer(`Attachment “${hit.filename}” removed from ${cmd.caseNumber}.`);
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
        setAnswer(`Case created from template “${tpl.template_name}” for ${cmd.patientName || 'the patient'} at ${chosen.name} — ${created.case_number}, PKR ${price.toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not create the case.'); }
      return WRITE_OK;
    }
    /* ── Lab / clinic lifecycle ───────────────────────────────────────── */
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
      if (!chosen || !hit) { return failed(`No contact matching “${cmd.contactName}” at that clinic.`); }
      try {
        deleteLabContact(hit.id);
        setAnswer(`Contact “${hit.name}” removed from ${chosen.name}.`);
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
    /* ── Catalog extras ───────────────────────────────────────────────── */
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
        setAnswer(`Case type “${cmd.caseTypeName}” added at PKR ${Number(cmd.caseTypeBasePrice || 0).toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not add the case type.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'updateCaseType' && cmd.caseTypeName) {
      const blocked = deny('catalog:edit');
      if (blocked) { return failed(blocked); }
      const ct = (caseTypes || []).find((t) => t.name.toLowerCase() === cmd.caseTypeName!.toLowerCase())
        || (caseTypes || []).find((t) => t.name.toLowerCase().includes(cmd.caseTypeName!.toLowerCase()));
      if (!ct) { return failed(`No case type named “${cmd.caseTypeName}”.`); }
      try {
        updateCaseType(ct.id, {
          base_price: cmd.caseTypeBasePrice !== undefined ? Number(cmd.caseTypeBasePrice) : undefined,
          category: cmd.caseTypeCategory || undefined,
          lead_time_days: cmd.caseTypeLeaderDays !== undefined ? Number(cmd.caseTypeLeaderDays) : undefined,
          material_system: cmd.caseTypeMaterial || undefined,
          description: cmd.caseTypeDescription || undefined,
        } as never);
        setAnswer(`Case type “${ct.name}” updated.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the case type.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'deleteCaseType' && cmd.caseTypeName) {
      const blocked = deny('catalog:edit');
      if (blocked) { return failed(blocked); }
      const ct = (caseTypes || []).find((t) => t.name.toLowerCase() === cmd.caseTypeName!.toLowerCase())
        || (caseTypes || []).find((t) => t.name.toLowerCase().includes(cmd.caseTypeName!.toLowerCase()));
      if (!ct) { return failed(`No case type named “${cmd.caseTypeName}”.`); }
      try {
        deleteCaseType(ct.id);
        setAnswer(`Case type “${ct.name}” deleted from the catalog.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the case type. A category may block it.'); }
      return WRITE_OK;
    }
    if (cmd.kind === 'slaSave' && cmd.slaDays) {
      try {
        const current = loadSlaSettings();
        saveSlaSettings({ ...current, ...Object.fromEntries(Object.entries(cmd.slaDays).filter(([, v]) => v !== undefined)) } as never);
        const next = loadSlaSettings();
        setAnswer(`SLA updated — urgent ${next.urgent}d, high ${next.high}d, normal ${next.normal}d, low ${next.low}d.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not save SLA settings.'); }
      return WRITE_OK;
    }
    /* ── Billing depth ────────────────────────────────────────────────── */
    if (cmd.kind === 'recordAdjustment' && cmd.adjustmentType) {
      const blocked = deny('payment:record');
      if (blocked) { return failed(blocked); }
      const chosen = findLabByHint(labs || [], cmd.clinicHint);
      if (!chosen) { return failed('I could not match that clinic.'); }
      try {
        const adj = recordAccountAdjustment(chosen.id, cmd.adjustmentType, cmd.amount, cmd.reason || 'Recorded by voice');
        setAnswer(`${cmd.adjustmentType.replace(/_/g, ' ')} of PKR ${cmd.amount.toLocaleString()} recorded for ${chosen.name} — ${adj.adjustment_number}.`);
        setStatus('done'); setPending(null); setPendingNote('');
        return { ok: true, error: null, after: { kind: 'recordAdjustment', adjustmentNumber: adj.adjustment_number, clinic: chosen.name, amount: cmd.amount, type: cmd.adjustmentType } };
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not record the adjustment.'); }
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
      if (!chosen || !hit) { return failed('No matching adjustment found. Say “list adjustments” first.'); }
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
      if (!hit) { return failed(`No payment ${cmd.receiptNumber} found. Say “list payments” first.`); }
      try {
        const ok = deletePaymentV2(hit.id);
        if (!ok) return failed('Could not delete that payment.'); setAnswer(`Payment ${cmd.receiptNumber} deleted and its allocation reversed.`);
        setStatus('done'); setPending(null); setPendingNote('');
        return { ok: true, error: null, after: { kind: 'deletePayment', receiptNumber: cmd.receiptNumber, amount: hit.amount } };
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the payment.'); }
    }
    if (cmd.kind === 'updatePayment' && cmd.receiptNumber && cmd.newAmount) {
      const blocked = deny('payment:edit');
      if (blocked) { return failed(blocked); }
      const want = cmd.receiptNumber.toUpperCase();
      const hit = (allPayments || []).find((p) => [p.receipt_number, p.payment_number, p.id].filter(Boolean).some((x) => String(x).toUpperCase() === want));
      if (!hit) { return failed(`No payment ${cmd.receiptNumber} found.`); }
      try {
        const ok = updatePaymentAmountV2(hit.id, cmd.newAmount);
        if (!ok) return failed('Refused — the new amount may overpay the invoice.'); setAnswer(`Payment ${cmd.receiptNumber} changed to PKR ${cmd.newAmount.toLocaleString()}.`);
        setStatus('done'); setPending(null); setPendingNote('');
        return { ok: true, error: null, after: { kind: 'updatePayment', receiptNumber: cmd.receiptNumber, from: hit.amount, to: cmd.newAmount } };
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update the payment.'); }
    }
    if (cmd.kind === 'issueCreditNote' && cmd.invoiceNumber) {
      const blocked = deny('credit:issue');
      if (blocked) { return failed(blocked); }
      const inv = (invoices || []).find((i) => i.invoice_number.toUpperCase() === cmd.invoiceNumber!.toUpperCase());
      if (!inv) { return failed(`No invoice ${cmd.invoiceNumber} found.`); }
      try {
        const adj = issueCreditNoteV2({
          clinicId: inv.lab_id, invoiceId: inv.id, amount: cmd.amount,
          reasonCode: 'other', reasonText: cmd.reason || 'Issued by voice',
        });
        setAnswer(`Credit note issued on ${inv.invoice_number} for PKR ${cmd.amount.toLocaleString()} — ${adj.adjustment_number}.`);
        setStatus('done'); setPending(null); setPendingNote('');
        return { ok: true, error: null, after: { kind: 'issueCreditNote', adjustmentNumber: adj.adjustment_number, invoice: inv.invoice_number, amount: cmd.amount } };
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not issue the credit note.'); }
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
      if (!hit) { return failed(`No reconciliation item for “${cmd.referenceNumber}”.`); }
      try {
        if (cmd.kind === 'reconcileItem') {
          reconcileItemV2(hit.id, cmd.reason || 'Reconciled by voice');
          setAnswer(`Payment ${hit.reference_number} marked reconciled.`);
        } else {
          flagReconciliationExceptionV2(hit.id, cmd.reason || 'Flagged by voice');
          setAnswer(`Payment ${hit.reference_number} flagged — ${cmd.reason || 'exception recorded'}.`);
        }
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not update reconciliation.'); }
      return WRITE_OK;
    }
    /* ── Saved vouchers (job slips / invoice log) ─────────────────────── */
    if (cmd.kind === 'saveVoucher' && cmd.caseNumber) {
      const blocked = deny('case:edit');
      if (blocked) { return failed(blocked); }
      const target = findCaseByNumber(cmd.caseNumber);
      if (!target) { return failed(`I can’t find case ${cmd.caseNumber}.`); }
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
          notes: `Logged by voice${target.selected_teeth?.length ? ` — teeth ${target.selected_teeth.join(', ')}` : ''}`,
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
      if (!hit) { return failed(`No voucher ${cmd.voucherNumber} in the register. Say “list vouchers” first.`); }
      try {
        deleteSavedVoucher(hit.id);
        setAnswer(`Voucher ${hit.voucher_number} deleted from the register.`);
        setStatus('done'); setPending(null); setPendingNote('');
      } catch (err) { return failed(err instanceof Error ? err.message : 'Could not delete the voucher.'); }
      return WRITE_OK;
    }
    const { clinic, candidates } = resolveClinicForWrite(cmd.clinicHint) as { clinic?: { id: string; name: string }; candidates?: string[] };
    if (!clinic) {
      return failed(candidates?.length ? `Which clinic — ${candidates.join(', ')}?` : 'I could not match that clinic. Tell me the clinic name again.');
    }
    try {
      const date = getTodayStr();
      let after: unknown;
      if (cmd.kind === 'payment') {
        const { allocations, unapplied, missingInvoice } = planPaymentAllocations(cmd, clinic.id);
        if (missingInvoice) { return failed(`No outstanding invoice ${cmd.invoiceNumber} for ${clinic.name}.`); }
        const result = recordTransactionV2({
          clinicId: clinic.id, amount: cmd.amount, method: cmd.method, date,
          notes: pendingNote || 'Voice-confirmed payment', allocations,
          /* Any unapplied remainder is journaled to CUSTOMER_ADVANCES, so it
             must exist as an advance document too. The amber gate said so
             before the operator confirmed; false is only ever passed when
             there is nothing left over. */
          saveRemainingAsAdvance: unapplied > 0, isVerified: false,
        });
        setAnswer(`Payment posted for ${clinic.name}: receipt ${result.receiptNumber}.${unapplied > 0 ? ` PKR ${unapplied.toLocaleString()} kept as clinic advance credit (spendable from the advance wallet).` : ''}`);
        after = { kind: 'payment', receiptNumber: result.receiptNumber, clinic: clinic.name, amount: cmd.amount, allocations, unapplied };
      } else if (cmd.kind === 'advance') {
        const result = recordAdvanceDepositV2({
          clinicId: clinic.id, amount: cmd.amount, method: cmd.method, date,
          notes: pendingNote || 'Voice-confirmed advance deposit', isVerified: false,
        });
        setAnswer(`Advance deposit recorded for ${clinic.name}: receipt ${result.receiptNumber}.`);
        after = { kind: 'advance', receiptNumber: result.receiptNumber, clinic: clinic.name, amount: cmd.amount };
      } else {
        /* No money write may have a default. The old catch-all here posted an
           advance deposit for any kind that fell through its branch (J-18). */
        return failed('Unsupported command.');
      }
      setStatus('done');
      return { ok: true, error: null, after };
    } catch (err) {
      return failed(err instanceof Error ? err.message : 'Could not post the transaction.');
    }
  };

  const listen = () => {
    if (locked || sessionLocked || busy) return;
    // Push-to-tap and Always-On are mutually exclusive — stop the poller
    // so the manual clip isn't appended to the still-open speech path.
    stopAlwaysOn();
    // Cloud mic (Groq Whisper) — the only speech-input path that works in
    // Tauri/WebView2 (the built-in SpeechRecognition API is not exposed there).
    if (cloudMic) {
      void (async () => {
        setStatus('listening');
        setAnswer('Listening…');
        let startTimer: number | null = null;
        try {
          // Watchdog: if the mic doesn't start in time, surface an error.
          startTimer = window.setTimeout(() => {
            setStatus('error');
            setAnswer('Microphone did not start. Try again.');
          }, 4000);
          // Inline: mic → recorder → ready (no external promise chain).
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          window.clearTimeout(startTimer);
          startTimer = null;
          /* The lock may have arrived while the mic was being acquired:
             release it instead of recording behind the lock screen. */
          if (sessionLockedRef.current) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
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
              setAnswer('Transcribing…');
              const text = await transcribeWithGroq(blob);
              if (text) { setQuery(text); void submit(text, 'voice'); }
              else { setStatus('idle'); setAnswer('I didn’t catch that — try again, or type the question.'); }
            } finally { cloudStop.current = null; }
          }, 6000);
          cloudStop.current = () => { window.clearTimeout(timeout); recorder.stop(); stream.getTracks().forEach((t) => t.stop()); };
        } catch (err) {
          const msg = err instanceof Error && err.name === 'NotAllowedError'
            ? 'Microphone access is blocked. Allow microphone for this app in your system settings, then try again.'
            : 'Microphone is unavailable on this device. Type your question — the assistant answers it the same way.';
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
        : 'No Groq key saved yet. Paste one in Settings → Jarvis → Groq API key, or type the question.');
      return;
    }
    recRef.current?.stop();
    recRef.current = rec;
    setStatus('listening');
    setAnswer('Listening — speak now…');
    rec.onresult = (e) => {
      const transcript = Array.from(e.results).map((r) => r[0]?.transcript || '').join(' ').trim();
      if (transcript) { setQuery(transcript); void submit(transcript, 'voice'); }
    };
    rec.onerror = (e) => {
      const code = e?.error || 'unknown';
      const message =
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'Microphone is blocked. Click the padlock in the address bar → Allow for microphone, then try again.'
          : code === 'no-speech'
          ? 'No speech detected. Speak right after the listening icon appears.'
          : code === 'network'
          ? 'The built-in recognizer failed (Chrome/Edge need internet). Enable “Cloud microphone (Groq)” in Settings, or type the question.'
          : `Speech recognition failed (${code}). Try “Cloud microphone (Groq)” in Settings, or type the question.`;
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
  }, [voiceEnabled, user, open, locked, sessionLocked]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (!voiceEnabled) cancelSpeech(); }, [voiceEnabled]);
  useEffect(() => {
    if (!voiceEnabled) { setOnline(true); return; }
    let alive = true;
    // Probe once on mount; if offline, retry every 5s until we come back.
    let isOnline = true;
    const check = async () => {
      const ok = await probeAssistantTransport();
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

  /* The session lock (LockScreen) reaches this shell as a same-document
     event; the sessionStorage flag covers a reload while locked. */
  useEffect(() => {
    const onLock = (e: Event) => {
      const detail = (e as CustomEvent<{ locked?: boolean }>).detail;
      if (typeof detail?.locked === 'boolean') { setSessionLocked(detail.locked); return; }
      try { setSessionLocked(sessionStorage.getItem('dsw_locked') === '1'); } catch { setSessionLocked(true); }
    };
    window.addEventListener('dsw-session-lock', onLock);
    return () => window.removeEventListener('dsw-session-lock', onLock);
  }, []);

  /* A locked session has no live microphone or voice: stop the always-on
     poller (and any clip it is recording), the push-to-talk recognizer, the
     cloud recorder and any speech still reading an answer aloud. */
  useEffect(() => {
    if (!sessionLocked) return;
    stopAlwaysOn();
    recRef.current?.stop();
    recRef.current = null;
    cloudStop.current?.();
    cloudStop.current = null;
    cancelSpeech();
  }, [sessionLocked]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Always-on mode: armed while Always Listen is on and the orb is open. */
  const alwaysOnActive = !!userPreferences?.voice_always_listen && !!cloudMic && !locked && !sessionLocked;
  /* Always-on mode: arm the VAD poller while the orb is open + toggle on. */
  useEffect(() => {
    if (open && userPreferences?.voice_always_listen && !sessionLocked) {
      if (cloudMic) startAlwaysOn();
      else {
        stopAlwaysOn();
        setStatus('idle');
        setAnswer('Always-on needs Groq: save a key in Settings → Jarvis, or pause Always Listen.');
      }
    } else {
      stopAlwaysOn();
    }
    return stopAlwaysOn;
  }, [open, userPreferences?.voice_always_listen, cloudMic, sessionLocked]); // eslint-disable-line react-hooks/exhaustive-deps

  /* A "listening" *speech capture* pulse beats faster; the always-on beat
     is steady — the visual says "already listening" vs "listening now". */
  const orbState: VoiceOrbState =
    locked || sessionLocked ? 'locked' : status === 'listening' ? 'listening' : alwaysOnActive ? 'always_on' : status === 'thinking' ? 'thinking' : 'idle';
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  /* Console props: the current screen as a readable label, the redacted memory
     cards, and the same TTS call the compact panel uses. */
  const viewLabel = useMemo(
    () => (currentView || 'dashboard').replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    [currentView],
  );
  const memoryCards = useMemo(
    () => listMemories().slice(0, 8).map((m) => ({ ...m, answer: unwrapUntrustedData(m.answer) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [memoryCount, turns.length],
  );
  const speakAnswer = (text: string) => speak(text, {
    rate: userPreferences?.voice_tts_rate, voiceUri: userPreferences?.voice_tts_voice_uri,
    locale: userPreferences?.voice_locale || 'en-PK',
    allowClinicalDetail: !!userPreferences?.voice_read_clinical_detail,
    patientNames: patientNamesForSpeech,
  });

  if (!voiceEnabled || !user || !online) return null;

  return (
    <aside aria-label="Voice assistant" className="no-print pointer-events-none fixed bottom-24 right-4 sm:right-6 z-[90] flex flex-col items-end gap-2">
      {/* The orb is the single entry point; breathing idle → ring pulse while listening/thinking. */}
      <VoiceOrb
        state={orbState}
        locked={locked}
        onClick={toggle}
      />


      {open && !expanded && (
        <div className="pointer-events-auto w-80 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xl">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Jarvis {expanded ? '— dedicated panel' : ''}</span>
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => setExpanded(true)} aria-label="Open dedicated panel" title="Full-screen console" className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                <Maximize2 className="h-4 w-4" />
              </button>
              <button type="button" onClick={close} aria-label="Close voice assistant" className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>
            </div>
          </div>
          <div className="mt-3 min-h-[64px] whitespace-pre-wrap rounded-xl border border-slate-100 bg-slate-50 p-2.5 text-xs text-slate-700" role="status" aria-live="polite">
            {busy ? 'Thinking…' : answer || 'Ask Jarvis — balances, statements, payments, navigation — or just talk.'}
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
              <div className="flex items-center gap-1.5 font-bold"><CheckCircle2 className="h-4 w-4" />{pendingRisk === 'destructive' ? 'Destructive action — cannot be undone' : 'Confirm this change'}</div>
              <p className="mt-1.5">{answer}</p>
              {pendingRisk === 'destructive' ? (
                <>
                  <p className="mt-1 text-[10px] font-semibold text-rose-600">Type “{expectTyped}” to confirm this cannot be undone. Voice cannot confirm it.</p>
                </>
              ) : (
                <p className="mt-1 text-[10px] font-semibold text-amber-700">Say “confirm”, press Confirm, or say something else to change it.</p>
              )}
              <div className="mt-2 flex gap-2">
                {pendingRisk === 'destructive' ? (
                  <>
                    <input
                      type="text"
                      value={typedConfirm}
                      onChange={(e) => setTypedConfirm(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void submit(typedConfirm, 'typed'); }}
                      placeholder={`Type “${expectTyped}”`}
                      aria-label="Type to confirm"
                      className="min-w-0 flex-1 rounded-lg border border-amber-300 bg-white px-2.5 py-2 text-xs font-bold text-rose-900"
                    />
                    <button type="button" onClick={() => void submit(typedConfirm, 'button')} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700">Confirm destructive</button>
                    <button type="button" onClick={cancelGate} className="flex-1 rounded-lg border border-amber-300 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100">Cancel</button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => void submit('confirm')} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800">Confirm</button>
                    <button type="button" onClick={cancelGate} className="flex-1 rounded-lg border border-amber-300 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100">Cancel</button>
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
              placeholder="Ask Jarvis or type…"
              className="min-w-0 flex-1 rounded-lg border border-slate-200 px-2.5 py-2 text-xs"
              aria-label="Ask Jarvis"
            />
            <button type="button" onClick={listen} aria-label="Listen" title="Listen" className="ds-tap rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-100"><AudioLines className="h-4 w-4" /></button>
            <button type="submit" disabled={busy} aria-label="Ask" className="ds-tap rounded-lg bg-indigo-600 p-2 text-white hover:bg-indigo-700 disabled:opacity-50"><SendHorizonal className="h-4 w-4" /></button>
          </form>
          <p className="mt-2 text-[10px] text-slate-400">Mic: {alwaysOnActive ? 'Always listening (VAD + Groq Whisper).' : cloudMic ? 'Groq Whisper cloud transcription (audio goes to Groq).' : 'No cloud mic — save a Groq API key in Settings → Jarvis, or type the question.'} {groqReady ? 'Groq routing ON.' : 'Groq routing off — offline answers.'}</p>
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
          hasPending={!!pending || !!pendingDraft}
          pendingRisk={pendingRisk}
          expectTyped={expectTyped}
          typedConfirm={typedConfirm}
          choices={choices}
          onChoice={(choice: string) => void submit(choice)}
          onQueryChange={setQuery}
          onSubmit={(raw?: string) => {
            /* VoiceStudio's red Confirm/Enter submits no text: hand the token
               typed there over as explicit input, never as ambient state. */
            if (raw === undefined && pendingRisk === 'destructive') { void submit(typedConfirm, 'button'); return; }
            void submit(raw);
          }}
          onListen={listen}
          onSpeak={speakAnswer}
          onTypedConfirm={setTypedConfirm}
          onCancel={cancelGate}
          onClearMemories={() => { clearMemories(); setMemoryCount(0); }}
          onCollapse={() => setExpanded(false)}
          onClose={close}
        />
      )}
    </aside>
  );
};

/**
 * Gate the heavy voice surface on the operator's preference.
 *
 * VoiceShellInner subscribes to the full data slice and builds a patient-name
 * map over every case. When voice is off it still re-rendered on every case,
 * invoice and payment change. The gate reads only the narrow settings slice,
 * so a disabled voice costs one preference subscription and no data work.
 */
export const VoiceShell = React.memo(() => {
  const { userPreferences } = useAppSettings();
  if (!userPreferences?.voice_enabled) return null;
  return <VoiceShellInner />;
});
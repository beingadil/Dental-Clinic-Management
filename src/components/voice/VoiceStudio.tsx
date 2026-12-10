import React, { useEffect, useRef, useState } from 'react';
import {
  AudioLines, CheckCircle2, ClipboardCopy, Command, Cpu, History, Mic, Minimize2,
  Radio, SendHorizonal, ShieldCheck, Sparkles, Volume2, X,
} from 'lucide-react';
import { VoiceOrb, type VoiceOrbState } from './VoiceOrb';

export type StudioStatus = 'idle' | 'listening' | 'thinking' | 'typing' | 'locked' | 'error' | 'done';

export interface VoiceTurn {
  id: string;
  question: string;
  answer: string;
  toolId?: string;
  at: string;
  /** Still parked in a confirmation gate. */
  pending?: boolean;
}

export interface VoiceMemoryCard {
  id: string;
  question: string;
  answer: string;
}

interface Props {
  status: StudioStatus;
  busy: boolean;
  answer: string;
  query: string;
  contextLabel: string;
  turns: VoiceTurn[];
  memories: VoiceMemoryCard[];
  alwaysOn: boolean;
  cloudMic: boolean;
  groqReady: boolean;
  locked: boolean;
  hasPending: boolean;
  pendingRisk: 'write' | 'destructive';
  expectTyped: string | null;
  typedConfirm: string;
  /** 2–4 answers a tool offered instead of guessing. */
  choices: string[];
  onChoice: (choice: string) => void;
  onQueryChange: (value: string) => void;
  onSubmit: (raw?: string) => void;
  onListen: () => void;
  onSpeak: (text: string) => void;
  onTypedConfirm: (value: string) => void;
  onCancel: () => void;
  onClearMemories: () => void;
  onCollapse: () => void;
  onClose: () => void;
}

const STATUS_COPY: Record<StudioStatus, { label: string; note: string }> = {
  idle: { label: 'Ready', note: 'Say anything — Jarvis works from what you mean, not from a menu.' },
  listening: { label: 'Listening', note: 'Speak naturally. Stop talking and I take it from there.' },
  thinking: { label: 'Working', note: 'Reading your books, then acting.' },
  typing: { label: 'Needs you', note: 'A confirmation is waiting in the feed.' },
  locked: { label: 'Locked', note: 'This module is locked for your role.' },
  error: { label: 'Stopped', note: 'Something did not go through.' },
  done: { label: 'Answered', note: '' },
};

const PROMPTS: { tag: string; text: string; hint: string }[] = [
  { tag: 'money', text: 'Cash collected today', hint: 'Today\'s receipts, advances included' },
  { tag: 'money', text: 'Standings', hint: 'Who owes what, ranked' },
  { tag: 'cases', text: 'What is late?', hint: 'Every overdue delivery' },
  { tag: 'cases', text: 'Cases due today', hint: 'The bench load for today' },
  { tag: 'billing', text: 'Month close status', hint: 'What is closed, what is open' },
  { tag: 'screen', text: 'Open Analytics & Reports', hint: 'Jump straight there' },
  { tag: 'quality', text: 'QC summary this month', hint: 'First pass and rework' },
  { tag: 'help', text: 'What can you do?', hint: 'The full surface area' },
];

const timeOf = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** One card in the feed. `wide` cards stay readable in a masonry column. */
const Card: React.FC<{ children: React.ReactNode; className?: string; tone?: 'plain' | 'amber' | 'rose' }> = ({ children, className = '', tone = 'plain' }) => (
  <section
    className={`mb-4 break-inside-avoid rounded-2xl border backdrop-blur-xl ${
      tone === 'amber'
        ? 'border-amber-400/30 bg-amber-400/[0.06]'
        : tone === 'rose'
          ? 'border-rose-400/30 bg-rose-500/[0.07]'
          : 'border-white/10 bg-white/[0.035]'
    } ${className}`}
  >
    {children}
  </section>
);

const Eyebrow: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
  <div className={`font-mono text-[10px] font-bold uppercase tracking-[0.18em] ${className || 'text-slate-400'}`}>{children}</div>
);

/** The full-screen console: a live core on the left, a masonry feed on the right. */
export const VoiceStudio: React.FC<Props> = ({
  status, busy, answer, query, contextLabel, turns, memories, alwaysOn, cloudMic, groqReady, locked,
  hasPending, pendingRisk,   expectTyped, typedConfirm, choices, onChoice,
  onQueryChange, onSubmit, onListen, onSpeak,
  onTypedConfirm, onCancel, onClearMemories, onCollapse, onClose,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      window.setTimeout(() => setCopied(null), 1400);
    } catch { /* clipboard denied — nothing to report */ }
  };

  const orbState: VoiceOrbState = locked ? 'locked' : status === 'listening' ? 'listening' : alwaysOn ? 'always_on' : status === 'thinking' ? 'thinking' : 'idle';
  const meta = STATUS_COPY[status];
  const latest = turns[0];

  return (
    <div className="no-print pointer-events-auto fixed inset-0 z-[95] flex flex-col overflow-hidden bg-[#070a10] text-slate-200">
      <style>{`
        @keyframes jarvis-scan { 0% { transform: translateY(-100%); opacity: 0 } 12% { opacity: .5 } 100% { transform: translateY(100%); opacity: 0 } }
        @keyframes jarvis-bar { 0%,100% { transform: scaleY(.25) } 50% { transform: scaleY(1) } }
        @keyframes jarvis-drift { 0% { transform: translate3d(-4%, -2%, 0) scale(1) } 50% { transform: translate3d(4%, 3%, 0) scale(1.08) } 100% { transform: translate3d(-4%, -2%, 0) scale(1) } }
        /* The hairline grid of the command centre. Owned by a rule instead of
           an inline style so the surface has one owner. */
        .jarvis-grid {
          background-image:
            linear-gradient(to right, rgba(255,255,255,.14) 1px, transparent 1px),
            linear-gradient(to bottom, rgba(255,255,255,.14) 1px, transparent 1px);
          background-size: 56px 56px;
        }
      `}</style>

      {/* Atmosphere: two slow drifting lights and a hairline grid. Purely depth. */}
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -left-40 -top-40 h-[36rem] w-[36rem] rounded-full bg-emerald-500/10 blur-[120px]" style={{ animation: 'jarvis-drift 26s ease-in-out infinite' }} />
        <div className="absolute -bottom-52 right-0 h-[32rem] w-[32rem] rounded-full bg-indigo-500/10 blur-[130px]" style={{ animation: 'jarvis-drift 34s ease-in-out infinite reverse' }} />
        <div className="jarvis-grid absolute inset-0 opacity-[0.16]" style={{ maskImage: 'radial-gradient(ellipse at 50% 0%, black, transparent 72%)' }} />
      </div>

      {/* Top rail */}
      <header className="relative z-10 flex shrink-0 items-center gap-3 border-b border-white/10 px-5 py-3 sm:px-7">
        <div className="flex items-center gap-2.5">
          <span className="grid h-8 w-8 place-items-center rounded-xl border border-white/15 bg-white/5"><Sparkles className="h-4 w-4 text-emerald-300" /></span>
          <div>
            <div className="font-mono text-[12px] font-bold tracking-[0.32em] text-white">JARVIS</div>
            <div className="font-mono text-[9px] uppercase tracking-[0.22em] text-slate-500">command centre</div>
          </div>
        </div>

        <div className="mx-2 hidden h-8 w-px bg-white/10 sm:block" />

        <div className="hidden items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 sm:flex">
          <Command className="h-3 w-3 text-slate-500" />
          <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-slate-300">{contextLabel}</span>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.14em] ${
            locked ? 'border-rose-400/30 text-rose-300' : alwaysOn ? 'border-emerald-400/30 text-emerald-300' : 'border-white/10 text-slate-400'
          }`}>
            <span className={`h-1.5 w-1.5 rounded-full ${locked ? 'bg-rose-400' : alwaysOn ? 'animate-pulse bg-emerald-400' : 'bg-slate-500'}`} />
            {locked ? 'locked' : alwaysOn ? 'always on' : cloudMic ? 'push to talk' : 'type only'}
          </span>
          <button type="button" onClick={onCollapse} aria-label="Collapse panel" title="Back to the floating panel" className="rounded-lg border border-white/10 p-1.5 text-slate-400 transition-colors hover:bg-slate-900 hover:text-white">
            <Minimize2 className="h-4 w-4" />
          </button>
          <button type="button" onClick={onClose} aria-label="Close voice assistant" title="Close (Esc)" className="rounded-lg border border-white/10 p-1.5 text-slate-400 transition-colors hover:bg-slate-900 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="relative z-10 grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(300px,380px)_1fr]">
        {/* Core */}
        <div className="relative flex min-h-0 flex-col items-center justify-center gap-5 border-b border-white/10 px-6 py-8 lg:border-b-0 lg:border-r">
          <div className="relative grid place-items-center">
            <div aria-hidden className="absolute h-56 w-56 rounded-full border border-white/[0.06]" />
            <div aria-hidden className="absolute h-40 w-40 rounded-full border border-white/[0.08]" />
            <VoiceOrb state={orbState} locked={locked} onClick={onListen} />
            <div aria-hidden className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-emerald-300/60 to-transparent" style={{ animation: status === 'thinking' ? 'jarvis-scan 1.8s linear infinite' : 'none' }} />
          </div>

          <div className="text-center">
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-slate-500">state</div>
            <div className="mt-1 text-lg font-semibold tracking-tight text-white">{meta.label}</div>
            {meta.note && <p className="mx-auto mt-1 max-w-[17rem] text-[11px] leading-relaxed text-slate-400">{meta.note}</p>}
          </div>

          {/* Waveform: real state, not decoration. */}
          <div aria-hidden className="flex h-12 items-center gap-[3px]">
            {Array.from({ length: 36 }).map((_, i) => {
              const height = 6 + Math.abs(Math.sin(i * 1.7)) * 30;
              const live = status === 'listening' || alwaysOn || status === 'thinking';
              return (
                <span
                  key={i}
                  className={`w-[3px] rounded-full ${status === 'thinking' ? 'bg-amber-300/70' : live ? 'bg-emerald-300/70' : 'bg-white/15'}`}
                  style={{
                    height,
                    transformOrigin: 'center',
                    animation: live ? `jarvis-bar ${620 + (i % 7) * 90}ms ease-in-out ${i * 24}ms infinite` : 'none',
                    opacity: live ? 0.75 : 1,
                  }}
                />
              );
            })}
          </div>

          <div className="w-full max-w-[22rem] rounded-xl border border-white/10 bg-black/30 p-3">
            <Eyebrow>heard</Eyebrow>
            <p className="mt-1 min-h-[2.4rem] text-[13px] leading-snug text-slate-200">
              {query || latest?.question || <span className="text-slate-500">Nothing yet. Say “how much did we collect today”.</span>}
            </p>
          </div>
        </div>

        {/* Feed */}
        <div className="min-h-0 overflow-y-auto px-5 py-5 sm:px-7">
          {hasPending && (
            <Card tone={pendingRisk === 'destructive' ? 'rose' : 'amber'} className="p-4">
              <div className="flex items-start gap-2">
                <CheckCircle2 className={`mt-0.5 h-4 w-4 ${pendingRisk === 'destructive' ? 'text-rose-300' : 'text-amber-300'}`} />
                <div className="min-w-0 flex-1">
                  <Eyebrow className={pendingRisk === 'destructive' ? 'text-rose-300' : 'text-amber-300'}>
                    {pendingRisk === 'destructive' ? 'destructive — cannot be undone' : 'confirm this change'}
                  </Eyebrow>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-slate-100">{answer}</p>
                  {pendingRisk === 'destructive' ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <input
                        type="text"
                        value={typedConfirm}
                        onChange={(e) => onTypedConfirm(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') onSubmit(); }}
                        placeholder={`Type “${expectTyped}”`}
                        aria-label="Type to confirm"
                        className="min-w-0 flex-1 rounded-lg border border-rose-400/40 bg-slate-900 px-3 py-2 font-mono text-xs font-bold text-rose-300 placeholder:text-rose-300/40 focus:border-rose-300 focus:outline-none"
                      />
                      <button type="button" onClick={() => onSubmit()} className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-bold text-white transition-colors hover:bg-rose-500">Confirm destructive</button>
                      <button type="button" onClick={onCancel} className="rounded-lg border border-white/15 px-3 py-2 text-xs font-bold text-slate-300 transition-colors hover:bg-slate-900">Cancel</button>
                    </div>
                  ) : (
                    <div className="mt-3 flex gap-2">
                      <button type="button" onClick={() => onSubmit('confirm')} className="rounded-lg bg-amber-200 px-3 py-2 text-xs font-bold text-amber-900 transition-colors hover:bg-amber-100">Confirm</button>
                      <button type="button" onClick={onCancel} className="rounded-lg border border-white/15 px-3 py-2 text-xs font-bold text-slate-300 transition-colors hover:bg-slate-900">Cancel</button>
                    </div>
                  )}
                </div>
              </div>
            </Card>
          )}

          {busy && (
            <Card className="p-4">
              <Eyebrow className="text-amber-300">working</Eyebrow>
              <div className="mt-2 flex items-center gap-2 text-[13px] text-slate-300">
                <span className="h-2 w-2 animate-pulse rounded-full bg-amber-300" /> Reading the books…
              </div>
            </Card>
          )}

          {/* Errors are the one answer that never becomes a turn, so the feed
              shows it until the next question clears it. */}
          {!hasPending && !busy && status === 'error' && answer && (
            <Card tone="rose" className="p-4">
              <Eyebrow className="text-rose-300">stopped</Eyebrow>
              <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-rose-100">{answer}</p>
            </Card>
          )}

          <div className="columns-1 gap-4 xl:columns-2">
            {turns.filter((t) => !t.pending).slice(0, 8).map((turn, i) => (
              <Card key={turn.id} className="p-4">
                <div className="flex items-baseline justify-between gap-2">
                  <Eyebrow className={`truncate ${i === 0 ? 'text-emerald-300' : 'text-slate-500'}`}>{turn.toolId || 'answer'}</Eyebrow>
                  <span className="font-mono text-[10px] text-slate-600">{timeOf(turn.at)}</span>
                </div>
                <p className="mt-1.5 text-[12px] font-semibold text-slate-300">{turn.question}</p>
                <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed text-slate-200">{turn.answer}</p>
                {i === 0 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button type="button" onClick={() => onSpeak(turn.answer)} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 transition-colors hover:bg-slate-900"><Volume2 className="h-3.5 w-3.5" /> Speak again</button>
                    <button type="button" onClick={() => void copy(turn.answer)} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 transition-colors hover:bg-slate-900"><ClipboardCopy className="h-3.5 w-3.5" /> {copied === turn.answer ? 'Copied' : 'Copy'}</button>
                  </div>
                )}
              </Card>
            ))}

            <Card className="p-4">
              <div className="flex items-center gap-1.5"><Sparkles className="h-3.5 w-3.5 text-emerald-300" /><Eyebrow>start anywhere</Eyebrow></div>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {PROMPTS.map((p) => (
                  <button
                    key={p.text}
                    type="button"
                    onClick={() => onSubmit(p.text)}
                    className="group rounded-xl border border-white/10 bg-white/[0.03] p-2.5 text-left transition-colors hover:border-emerald-300/40 hover:bg-emerald-400/[0.07]"
                  >
                    <span className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-500 group-hover:text-emerald-300">{p.tag}</span>
                    <span className="mt-1 block text-[12px] font-semibold text-slate-200">{p.text}</span>
                    <span className="mt-0.5 block text-[10px] leading-snug text-slate-500">{p.hint}</span>
                  </button>
                ))}
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center gap-1.5"><History className="h-3.5 w-3.5 text-slate-400" /><Eyebrow>memory · {memories.length}</Eyebrow>
                {memories.length > 0 && <button type="button" onClick={onClearMemories} className="ml-auto font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500 transition-colors hover:text-rose-300">clear</button>}
              </div>
              <div className="mt-2 space-y-2">
                {memories.slice(0, 6).map((m) => (
                  <div key={m.id} className="rounded-lg border border-white/[0.06] bg-black/20 p-2">
                    <p className="text-[11px] font-semibold text-slate-300">{m.question}</p>
                    <p className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-slate-500">{m.answer}</p>
                  </div>
                ))}
                {memories.length === 0 && <p className="text-[11px] leading-relaxed text-slate-500">Answers you accept are kept here, redacted, so the assistant stops re-asking.</p>}
              </div>
            </Card>

            <Card className="p-4">
              <Eyebrow>system</Eyebrow>
              <ul className="mt-2 space-y-1.5 text-[11px] text-slate-400">
                <li className="flex items-center gap-2"><Mic className="h-3.5 w-3.5 text-slate-500" /> {alwaysOn ? 'Always listening (VAD + Whisper)' : cloudMic ? 'Push to talk · Whisper cloud' : 'No cloud mic — type, or add a key in Settings → Jarvis'}</li>
                <li className="flex items-center gap-2"><Cpu className="h-3.5 w-3.5 text-slate-500" /> {groqReady ? 'Tool-calling model connected' : 'No model key — answers limited to local logic'}</li>
                <li className="flex items-center gap-2"><Radio className="h-3.5 w-3.5 text-slate-500" /> Every action is audited; figures never come from the model</li>
                <li className="flex items-center gap-2"><ShieldCheck className="h-3.5 w-3.5 text-slate-500" /> Writes ask first · destructive actions need the typed token</li>
              </ul>
            </Card>
          </div>

          <p className="pb-2 text-center font-mono text-[9px] uppercase tracking-[0.2em] text-slate-600">ctrl + shift + v to summon · esc to close</p>
        </div>
      </div>

      {/* Composer */}
      {!busy && choices.length > 0 && (
        <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-2 border-t border-white/10 px-4 py-2.5 sm:px-6">
          <span className="font-mono text-[9px] uppercase tracking-[0.2em] text-slate-500">pick one</span>
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              onClick={() => onChoice(choice)}
              className="rounded-lg bg-emerald-300 px-2.5 py-1.5 text-[12px] font-semibold text-emerald-950 transition-colors hover:bg-emerald-200"
            >{choice}</button>
          ))}
        </div>
      )}

      <form className="relative z-10 flex shrink-0 items-center gap-2 border-t border-white/10 bg-black/40 px-4 py-3 backdrop-blur-xl sm:px-6"
        aria-label="Ask Jarvis"
        onSubmit={(e) => { e.preventDefault(); onSubmit(); }}
      >
        <button type="button" onClick={onListen} aria-label="Listen" title="Listen" className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-white/10 text-slate-300 transition-colors hover:border-emerald-300/40 hover:text-emerald-300">
          <AudioLines className="h-4 w-4" />
        </button>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Ask anything — balances, cases, printing, or what this screen does"
          aria-label="Ask Jarvis"
          className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-[13px] text-slate-100 placeholder:text-slate-500 focus:border-emerald-300/50 focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy}
          aria-label="Ask"
          className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-400 px-3.5 text-xs font-bold text-emerald-950 transition-colors hover:bg-emerald-300 disabled:opacity-40"
        >
          <SendHorizonal className="h-4 w-4" />
          <span className="hidden sm:inline">Send</span>
        </button>
      </form>
    </div>
  );
};

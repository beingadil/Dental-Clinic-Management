/**
 * Write gate + honest audit — static source scan.
 *
 * Two contracts are pinned here, both of which the shell used to break:
 *
 *  1. No write commits without the operator. The agentic loop only *proposes*
 *     a write; the shell parks it in a gate (amber confirmation for a normal
 *     write, red typed token for a destructive one) and executes it on approval.
 *     Nothing calls executeWrite directly from the loop result.
 *
 *  2. The audit trail tells the truth. A queued write is recorded with
 *     `confirmed: false`; the only entry that claims `confirmed: true` for a
 *     write is the one recorded when the amber gate is passed. An earlier
 *     version logged every non-destructive write as confirmed even though it
 *     auto-executed with no approval, which made the trail claim a sign-off that
 *     never happened.
 *
 * Read as text (deterministic, no module execution) like voiceToolsWiring.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

const shell = readSrc('components/voice/VoiceShell.tsx');

describe('every AI write is gated before it commits', () => {
  it('proposes writes through queueWrite instead of executing them', () => {
    expect(shell).toContain('if (result.pendingWrite) {');
    expect(/if \(result\.pendingWrite\)[\s\S]{0,500}?queueWrite\(/.test(shell),
      'the agentic loop result must go to queueWrite, not executeWrite').toBe(true);
    expect(/executeWrite\(\s*result\.pendingWrite/.test(shell),
      'no write may execute without passing a gate').toBe(false);
  });

  it('takes the risk from the tool result instead of assuming destructive', () => {
    expect(shell).toContain("result.risk === 'destructive' ? 'destructive' : 'write'");
    // queueWrite has no destructive default: the caller states the risk.
    expect(shell).toContain("risk: 'write' | 'destructive'");
  });

  it('keeps both gates and their confirmation branches', () => {
    expect(shell).toContain("pendingRisk === 'write'");
    expect(shell).toContain("pendingRisk === 'destructive'");
    // The amber branch is what actually runs an approved write. The window
    // covers the branch's yes/no vocabulary and revision hand-off before the
    // approved call, so it stays a real proximity check rather than a match
    // anywhere in the file.
    expect(/pendingRisk === 'write'[\s\S]{0,1800}?await executeWrite\(cmd\)/.test(shell))
      .toBe(true);
  });
});

describe('the audit trail does not claim approvals that never happened', () => {
  it('records a queued write as unconfirmed, whatever its risk', () => {
    expect(/auditAiAction\(\s*cmd\.kind,[\s\S]{0,160}?risk,\s*false\)/.test(shell),
      'queueWrite must record confirmed: false').toBe(true);
  });

  it('records `write` as confirmed only inside the amber confirmation branch', () => {
    const confirmedWrites = [...shell.matchAll(/'write',\s*true/g)].map((m) => m.index ?? -1);
    const amberGate = shell.indexOf("pendingRisk === 'write'");
    expect(amberGate).toBeGreaterThan(-1);
    // Every confirmed write row — the applied one and the failed one — is
    // recorded inside the gate, after the write has run.
    expect(confirmedWrites.length).toBeGreaterThanOrEqual(1);
    for (const at of confirmedWrites) expect(at).toBeGreaterThan(amberGate);
    expect(shell).toContain("'failed', message");
  });

  it('records destructive writes as unconfirmed until the token matches', () => {
    // The queued destructive entry carries confirmed: false via the risk param…
    expect(/queueWrite\(\s*result\.pendingWrite,/.test(shell)).toBe(true);
    // …and the confirmed one is inside the destructive match branch.
    const confirmedDestructive = shell.indexOf("'destructive', true");
    expect(confirmedDestructive).toBeGreaterThan(shell.indexOf("pendingRisk === 'destructive'"));
  });
});

describe('an approved write is only recorded as applied once it succeeded', () => {
  it('has executeWrite report success or failure to the gate', () => {
    expect(shell).toContain('const executeWrite = (cmd: WriteCommand): WriteResult =>');
    expect(shell).toContain('const failed = (message: string): WriteResult =>');
    expect(shell).toContain('return failed(');
    // The every-branch refusals (permission denied, lookup miss) report through it.
    expect(/if \(blocked\) \{ return failed\(blocked\); \}/.test(shell)).toBe(true);
  });

  it('writes the confirmed row after the write ran, from its outcome', () => {
    const amberGate = shell.indexOf("pendingRisk === 'write'");
    const ran = shell.indexOf('const outcome = await executeWrite(cmd);', amberGate);
    const row = shell.indexOf("'write', true", amberGate);
    expect(ran).toBeGreaterThan(amberGate);
    expect(row, 'the confirmed row must follow the write, not the approval').toBeGreaterThan(ran);
    expect(shell).toContain("outcome.ok ? 'applied' : 'failed', outcome.error");
  });

  it('records the honest failure row when the write did not apply', () => {
    expect(/outcome\.ok \? 'applied' : 'failed', outcome\.error\)/.test(shell)).toBe(true);
    // A throw still produces a failed row rather than a confirmed one.
    expect(shell).toContain("'write', true, 'failed', message");
  });
});

describe('AI writes reach the durable audit history', () => {
  it('logs a non-read action to audit_events, with no row for reads', () => {
    expect(shell).toContain('auditRepo.log(jarvisDurableAuditRow(');
    expect(/if \(risk === 'read'\) return;/.test(shell),
      'reads must not be copied into the durable change log').toBe(true);
  });

  it('carries who, what, before/after and the confirmation flag', () => {
    expect(shell).toContain('actor: user?.name || \'Jarvis\'');
    expect(shell).toContain('confirmed,');
  });
});

describe('JarvisProvider is not a second write path', () => {
  const provider = readSrc('context/JarvisProvider.tsx');

  it('has no sendCommand or stub write callbacks left', () => {
    expect(provider).not.toContain('sendCommand');
    expect(provider).not.toContain('runAgenticLoop');
    expect(provider).not.toContain('executeWrite');
    expect(/updateCase|addLab: \(\)/.test(provider),
      'the stub write callbacks must be gone').toBe(false);
  });

  it('keeps only the Rust→UI event bridge', () => {
    expect(provider).toContain("'jarvis-ui-action'");
    expect(provider).toContain('fillJarvisForm');
    expect(provider).toContain('setCurrentView');
  });
});

/**
 * Voice wiring consistency — static source scan.
 *
 * The voice registry (src/services/voiceRegistry.ts) is the single source of
 * truth for what voice can do. The confirmation shell
 * (src/components/voice/VoiceShell.tsx) and the strict write parser
 * (src/services/voiceWrite.ts) must stay consistent with it: every registry
 * tool id must exist, every shell-confirmable kind must have a branch and a
 * WriteCommand union member, and the help/fallback surface must stay useful.
 *
 * These tests read the sources as text (deterministic, no module execution)
 * and fail with a descriptive message naming the missing id/kind.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/${rel}`, import.meta.url)), 'utf8');

const registry = readSrc('services/voiceRegistry.ts');
const shell = readSrc('components/voice/VoiceShell.tsx');
const write = readSrc('services/voiceWrite.ts');
const assistant = readSrc('services/voiceAssistant.ts');

/** Tool ids the registry must declare (id: '<id>'). */
const REGISTRY_TOOL_IDS = [
  'cashCollected',
  'overdueCases',
  'standings',
  'monthClose',
  'clinicBalance',
  'statement',
  'ledger',
  'outstanding',
  'advanceWallet',
  'invoiceSearch',
  'narrate',
  'briefing',
  'navigate',
  'recordPayment',
  'recordAdvance',
  'createClinic',
  'setCaseStatus',
  'updateClinicField',
  'updateClinicDoctor',
  'addCaseNote',
  'recordQc',
  'archiveCase',
  'printSettingsSave',
  'printSectionsSave',
  'notificationConfigSave',
  'closeMonth',
  'addClinicContact',
  'addClinicAddress',
  'addPricingOverride',
  'help',
  'caseUpdateFields',
  'casePriority',
  'bulkCaseStatus',
  'restoreCase',
  'caseTemplateSave',
  'deleteCase',
  'purgeCase',
];

/**
 * WriteCommand kinds the shell must branch on. Every kind listed here also
 * needs a member in the WriteCommand union (see tests below).
 *
 * Note on 'advance': the advance-deposit confirmation is an explicit
 * `kind === 'advance'` branch. It used to be the catch-all `else` after the
 * payment branch, which posted an advance deposit for any unknown kind
 * (J-18) — a money write must never have that default.
 */
const SHELL_BRANCH_KINDS = [
  'createClinic',
  'setCaseStatus',
  'updateClinicDoctor',
  'addCaseNote',
  'recordQc',
  'archiveCase',
  'updateClinicField',
  'printSettingsSave',
  'printSectionsSave',
  'notificationConfigSave',
  'closeMonth',
  'addClinicContact',
  'addClinicAddress',
  'addPricingOverride',
  'createCase',
  'payment',
  'advance',
  'caseUpdateFields',
  'casePriority',
  'bulkCaseStatus',
  'restoreCase',
  'caseTemplateSave',
  'deleteCase',
  'purgeCase',
];

/** Distinct capabilities the help tool should mention (case-insensitive substrings). */
const HELP_CAPABILITY_PROBES = [
  'briefing',
  'statement',
  'ledger',
  'outstanding',
  'advance wallet',
  'balance',
  'standings',
  'overdue',
  'cash collected',
  'month close',
  'export',
  'pricing override',
  'notification',
  'print settings',
  'payment',
  'advance deposit',
  'add clinic',
  'case',
  'archive',
  'qc',
  'doctor',
  'note',
  'code',
  'open any screen',
];

describe('voice registry tool ids', () => {
  it('declares every required tool id', () => {
    const missing = REGISTRY_TOOL_IDS.filter((id) => !registry.includes(`id: '${id}'`));
    expect(
      missing,
      `voiceRegistry.ts is missing required tool id(s): ${missing.join(', ')}`,
    ).toEqual([]);
  });
});

describe('VoiceShell write execution', () => {
  it('branches on every required WriteCommand kind in executeWrite', () => {
    const missing: string[] = [];
    for (const kind of SHELL_BRANCH_KINDS) {
      if (kind === 'advance') {
        // An explicit branch: the advance deposit must never be the default
        // for an unknown kind.
        const hasAdvanceBranch =
          shell.includes("else if (cmd.kind === 'advance')")
          && /recordAdvanceDepositV2/.test(shell);
        if (!hasAdvanceBranch) missing.push('advance (expected `else if (cmd.kind === \'advance\')` calling recordAdvanceDepositV2)');
        continue;
      }
      if (!shell.includes(`kind === '${kind}'`)) {
        missing.push(kind);
      }
    }
    expect(
      missing,
      `VoiceShell.tsx is missing a write branch for kind(s): ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('never treats an unsupported kind as an advance deposit', () => {
    const start = shell.indexOf('const executeWrite');
    const end = shell.indexOf('const listen');
    expect(start, 'executeWrite is defined in VoiceShell').toBeGreaterThan(-1);
    expect(end, 'listen follows executeWrite').toBeGreaterThan(start);
    const block = shell.slice(start, end);
    // The advance branch is explicit...
    expect(block).toMatch(/else if \(cmd\.kind === 'advance'\)/);
    // ...so an unknown kind cannot reach recordAdvanceDepositV2...
    expect(block).not.toMatch(/\}\s*else\s*\{\s*const result = recordAdvanceDepositV2/);
    // ...and executeWrite refuses it instead of returning a fake success.
    expect(block).toMatch(/return failed\(['"]Unsupported command/);
  });

  it('names every WriteCommand union member somewhere in executeWrite', () => {
    const ifaceStart = write.indexOf('export interface WriteCommand');
    const unionMatch = ifaceStart === -1 ? null : write.slice(ifaceStart).match(/kind:\s*([^;]+);/);
    const kinds = unionMatch ? [...unionMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
    expect(kinds.length, 'WriteCommand union members are readable').toBeGreaterThan(0);
    const start = shell.indexOf('const executeWrite');
    const end = shell.indexOf('const listen');
    const block = shell.slice(start, end);
    const missing = kinds.filter((kind) => !block.includes(`'${kind}'`));
    expect(
      missing,
      `executeWrite has no branch naming kind(s): ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('gates every write; no auto-execute, no Confirm phrases', () => {
    // Writes only run from the confirmation branches, never from the loop.
    expect(shell.includes('const executeWrite = (cmd: WriteCommand): WriteResult =>'),
      'VoiceShell.tsx should execute writes via executeWrite').toBe(true);
    expect(/executeWrite\(\s*result\.pendingWrite/.test(shell),
      'no write may execute straight from the agentic loop result').toBe(false);
    expect(/queueWrite\(\s*result\.pendingWrite,/.test(shell),
      'every pending write must park in queueWrite').toBe(true);
    // Fixed-phrase flow is gone.
    expect(/Confirm:/.test(shell), 'no "Confirm:" phrases remain in the voice stack').toBe(false);
    expect(shell.includes('confirmPending'), 'confirmPending is removed').toBe(false);
    // Both gates are present: amber for writes, red typed token for destructive.
    expect(shell.includes("pendingRisk === 'write'"), 'amber write gate intact').toBe(true);
    expect(shell.includes("pendingRisk === 'destructive'"), 'destructive gate intact').toBe(true);
    expect(/slotMode|STAGE_TOKEN_MAP|detectStageWord|rankCandidates|setCaseContext/.test(shell),
      'no fixed-phrase routing helpers remain').toBe(false);
  });
});

describe('voiceWrite WriteCommand union', () => {
  const ifaceStart = write.indexOf('export interface WriteCommand');
  const unionMatch = ifaceStart === -1
    ? null
    : write.slice(ifaceStart).match(/kind:\s*([^;]+);/);
  const kindUnion = unionMatch ? unionMatch[1] : '';

  it('exposes a kind union on WriteCommand', () => {
    expect(
      kindUnion.length > 0,
      'voiceWrite.ts: could not locate the `kind:` union inside `export interface WriteCommand`',
    ).toBe(true);
  });

  it('includes every kind the shell branches on', () => {
    const missing = SHELL_BRANCH_KINDS.filter((kind) => !kindUnion.includes(`'${kind}'`));
    expect(
      missing,
      `voiceWrite.ts WriteCommand union is missing kind(s): ${missing.join(', ')} (union found: ${kindUnion.trim()})`,
    ).toEqual([]);
  });
});

describe('voice help + fallback surface', () => {
  const helpStart = registry.indexOf("id: 'help'");
  const nextTool = helpStart === -1 ? -1 : registry.indexOf("id: '", helpStart + 1);
  const helpBlock = helpStart === -1
    ? ''
    : registry.slice(helpStart, nextTool === -1 ? undefined : nextTool);

  it('help tool block can be located in the registry', () => {
    expect(
      helpBlock.length > 0,
      "voiceRegistry.ts: could not locate the `id: 'help'` tool block",
    ).toBe(true);
  });

  it('help tool mentions at least 8 distinct capabilities', () => {
    const lower = helpBlock.toLowerCase();
    const found = HELP_CAPABILITY_PROBES.filter((probe) => lower.includes(probe));
    expect(
      found.length >= 8,
      `voiceRegistry.ts help tool mentions only ${found.length} known capability probe(s) (${found.join(', ') || 'none'}); expected at least 8 distinct capabilities. Probes checked: ${HELP_CAPABILITY_PROBES.join(', ')}`,
    ).toBe(true);
  });

  it('assistant fallback asks a natural question through the agentic loop', () => {
    // Intent resolution is via Groq tool calling; the no-match fallback is a
    // natural general question — never a canned keyword phrase list.
    expect(assistant.includes('runAgenticLoop'),
      'voiceAssistant.ts must route through the agentic loop').toBe(true);
    expect(assistant.includes('noActionText'),
      'voiceAssistant.ts should define the natural-question fallback').toBe(true);
    expect(assistant.includes('buildClarification'),
      'legacy canned fallback helper should be removed').toBe(false);
    expect(/confirm\b\s*[:=]/.test(assistant), 'no Confirm phrases in voiceAssistant').toBe(false);
  });
});

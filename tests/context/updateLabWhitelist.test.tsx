// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';
import type { DentalLab } from '../../src/types';

/**
 * LAB-03 at the command layer: whatever arrives from a caller, `updateLab`
 * must never rewrite identity (`id`, `person_id`) and must never store a
 * non-numeric opening balance. The contact fields it is meant to edit still
 * update. This is the defence behind the voice tool's own allowlist.
 */

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const Probe: React.FC = () => {
  latest = useApp();
  return null;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(() => {
  cleanup();
  latest = null;
});

const boot = async () => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(latest).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

const makeLab = (name: string): DentalLab => {
  let lab: DentalLab | null = null;
  act(() => {
    lab = app().addLab({
      name,
      contact_person: 'Dr Whitelist',
      phone: '0300-0000000',
      email: 'whitelist@example.test',
      address: '1 Whitelist Street',
    });
  });
  return lab!;
};

describe('updateLab refuses identity and invalid money, keeps real edits (LAB-03)', () => {
  it('never rewrites the clinic id or person id', async () => {
    await boot();
    const lab = makeLab('Whitelist Clinic A');

    act(() => {
      app().updateLab(lab.id, { id: 'hijacked-id', person_id: 'hijacked-person' } as never);
    });

    expect(app().labs.some((l) => l.id === 'hijacked-id')).toBe(false);
    const still = app().labs.find((l) => l.id === lab.id);
    expect(still).toBeTruthy();
    expect((still as unknown as { person_id?: string }).person_id).not.toBe('hijacked-person');
  });

  it('rejects a non-numeric or negative opening balance instead of storing it', async () => {
    await boot();
    const lab = makeLab('Whitelist Clinic B');

    expect(() =>
      act(() => {
        app().updateLab(lab.id, { opening_balance: 'abc' as never });
      }),
    ).toThrow(/opening balance/i);

    expect(() =>
      act(() => {
        app().updateLab(lab.id, { opening_balance: -5 });
      }),
    ).toThrow(/opening balance/i);

    expect(app().labs.find((l) => l.id === lab.id)?.opening_balance).toBe(0);
  });

  it('still updates an allowed contact field', async () => {
    await boot();
    const lab = makeLab('Whitelist Clinic C');

    act(() => {
      app().updateLab(lab.id, { phone: '0311-9999999', city: 'Lahore' });
    });

    const edited = app().labs.find((l) => l.id === lab.id);
    expect(edited?.phone).toBe('0311-9999999');
    expect(edited?.city).toBe('Lahore');
  });

  it('a voice-allowed field still reaches the clinic record end to end', async () => {
    await boot();
    const lab = makeLab('Whitelist Clinic D');

    const tool = VOICE_TOOLS.find((t) => t.id === 'updateClinicField')!;
    const res = await tool.run({} as never, { clinic: lab.name, field: 'phone', value: '0322-1234567' });
    expect(res).toMatchObject({ kind: 'action', risk: 'write' });
    const pending = (res as { pending: { field: keyof DentalLab; value: string } }).pending;

    act(() => {
      app().updateLab(lab.id, { [pending.field]: pending.value });
    });

    expect(app().labs.find((l) => l.id === lab.id)?.phone).toBe('0322-1234567');
  });
});

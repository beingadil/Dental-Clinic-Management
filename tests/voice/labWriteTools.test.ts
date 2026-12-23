import { describe, it, expect } from 'vitest';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';

/**
 * LAB-03: the LLM tool `updateClinicField` used to cast whatever field name the
 * model produced (`id`, `opening_balance`, `person_id`, ...) and propose it as a
 * write. VoiceShell then merged `{ [field]: value }` into the clinic record:
 * a hallucinated `id` rewrote the primary key in state while cases and invoices
 * kept pointing at the old one (the next sync aborts on the FK), and a string
 * `opening_balance` poisoned every financial summary with NaN.
 *
 * The tool must only ever propose the six fields it advertises, and refuse the
 * rest as a plain answer with no pending command.
 */

const run = async (args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === 'updateClinicField');
  expect(tool, 'updateClinicField is registered').toBeTruthy();
  return tool!.run({} as never, args);
};

describe('updateClinicField only edits the six advertised clinic fields (LAB-03)', () => {
  it.each(['id', 'opening_balance', 'opening_balance_type', 'person_id', 'lab_id', 'created_at', 'rating'])(
    'refuses field "%s" and proposes nothing',
    async (field) => {
      const res = await run({ clinic: 'Mir Dental', field, value: 'hijacked' });
      expect(res).toMatchObject({ kind: 'read' });
      expect((res as { pending?: unknown }).pending).toBeUndefined();
      expect((res as { text: string }).text).toMatch(/name|phone|email|address|city|doctor/i);
    },
  );

  it.each(['name', 'phone', 'email', 'address', 'city', 'doctor'])(
    'still proposes the allowed field "%s"',
    async (field) => {
      const res = await run({ clinic: 'Mir Dental', field, value: '0300-1234567' });
      expect(res).toMatchObject({ kind: 'action', risk: 'write' });
      expect((res as { pending: { kind: string; field: string } }).pending).toMatchObject({
        kind: 'updateClinicField',
        field,
      });
    },
  );
});

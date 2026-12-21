import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MIGRATIONS } from '../../src/db/migrations';

/**
 * The findings that were pure documentation drift (DATA-21, J-25, AUTH-14):
 * a document that describes a system the code no longer is. These pin the
 * statements that had gone stale, so they cannot silently drift back.
 */
const doc = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('documentation matches the code', () => {
  it('DATABASE.md states the real migration count and schema version', () => {
    const latest = MIGRATIONS[MIGRATIONS.length - 1].version;
    const text = doc('docs/DATABASE.md');
    expect(text).toContain(`Current: ${MIGRATIONS.length} applied migrations`);
    expect(text).toContain(`Schema (v${latest})`);
  });

  it('VOICE_ASSISTANT.md does not list the dead voice_groq_enabled preference', () => {
    expect(doc('docs/VOICE_ASSISTANT.md')).not.toContain('voice_groq_enabled');
  });

  it('SECURITY.md does not promise patient data never leaves the machine', () => {
    const text = doc('SECURITY.md');
    expect(text).not.toMatch(/Patient data never leaves the machine/);
    // The correction has to name the opt-in paths that do leave it.
    expect(text).toMatch(/Jarvis/);
    expect(text).toMatch(/provider/i);
  });
});

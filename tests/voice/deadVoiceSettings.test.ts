/**
 * J-20: `voice_cloud_transcription` and `voice_confirmation_mode` were declared
 * in the preferences type but read by no code and exposed by no settings UI.
 * A preference that promises consent or behavior and does nothing is worse than
 * no preference: consent for cloud mic is the explicit mic press / Always
 * Listen toggle, and the gate is always a visible card.
 *
 * This guard fails if either dead setting comes back without an implementation.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const DEAD = ['voice_cloud_transcription', 'voice_confirmation_mode'];

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

describe('dead voice settings', () => {
  it('nothing declares or reads a voice preference without an implementation', () => {
    const hits: string[] = [];
    for (const file of walk(SRC)) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const text = readFileSync(file, 'utf8');
      for (const name of DEAD) if (text.includes(name)) hits.push(`${file}: ${name}`);
    }
    expect(hits, `Dead voice setting(s) reintroduced: ${hits.join(', ')}`).toEqual([]);
  });
});

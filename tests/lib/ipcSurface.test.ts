// Node-environment test (no DOM): reads the Rust command registry and the
// capability file, and scans src/ for callers.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

/**
 * Registered IPC surface vs. what the app actually calls.
 *
 * Every registered command is reachable by any injected script, whether or not
 * the app itself uses it. An unused command is pure attack surface: `file_sha256`
 * reads whole files, and `dialog:default` also grants `open` and `message`,
 * which nothing in src/ calls. The capability file reads as least privilege
 * but is not, so this pins the actual surface.
 */

const root = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) ? [full] : [];
  });
}

describe('registered IPC surface', () => {
  it('does not register file_sha256, which no caller uses', () => {
    // The command reads and hashes whole files in the app-data and staging
    // dirs. Nothing in src/ invokes it, so it only widens what an injected
    // script can reach. Register it again only together with a real caller.
    expect(read('src-tauri/src/lib.rs')).not.toMatch(/\bfile_sha256\b/);
    const callers = sourceFiles(resolve(root, 'src')).filter((f) =>
      readFileSync(f, 'utf8').includes('file_sha256'),
    );
    expect(callers).toEqual([]);
  });

  it('grants the dialog plugin only the save dialog the app uses', () => {
    // `dialog:default` grants allow-open and allow-message as well; only the
    // native save dialog is called (saveFile.ts, printPipeline.ts).
    const capability = JSON.parse(
      read('src-tauri/capabilities/default.json'),
    ) as { permissions: string[] };
    expect(capability.permissions).not.toContain('dialog:default');
    expect(capability.permissions).toContain('dialog:allow-save');
  });
});

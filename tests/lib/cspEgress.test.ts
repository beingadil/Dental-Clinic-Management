// Node-environment test (no DOM): reads the shipped Tauri config and Rust sources.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Webview egress contract.
 *
 * `connect-src` is the webview's egress boundary. The assistant's provider
 * calls run in Rust (`jarvis_ai.rs`), so naming a provider host here re-opens
 * a channel for any injected script to POST patient data to that host with
 * its own key - the request is sent even when CORS blocks the response.
 *
 * The Groq reachability probe used to `fetch` api.groq.com from the page,
 * which is why the host was allowed. It now belongs to the keyless Rust
 * `jarvis_probe` command, and this test keeps the two halves in step.
 */
const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
  app: { security: { csp: string } };
};
const csp = conf.app.security.csp;
const connectSrc =
  csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('connect-src')) ?? '';

describe('webview network egress', () => {
  it('does not allow direct provider egress from the webview', () => {
    expect(connectSrc).not.toContain('api.groq.com');
    expect(connectSrc).not.toContain('openrouter.ai');
    expect(connectSrc).not.toContain('api.openai.com');
  });

  it('keeps the IPC channel the Rust-side calls go through', () => {
    expect(connectSrc).toContain('ipc:');
    expect(connectSrc).toContain('http://ipc.localhost');
  });

  it('has a keyless Rust probe to replace the webview fetch', () => {
    const jarvis = read('src-tauri/src/jarvis_ai.rs');
    const lib = read('src-tauri/src/lib.rs');
    expect(jarvis).toMatch(/pub async fn jarvis_probe\(\)/);
    expect(lib).toContain('jarvis_ai::jarvis_probe');
  });
});

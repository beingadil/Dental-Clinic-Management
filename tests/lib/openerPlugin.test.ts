import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The opener plugin contract.
 *
 * `open_external` (lib.rs) and the print/PDF hand-off (pdf_save.rs) call
 * `app.opener()`. That resolves `Opener` from Tauri's managed state, and
 * `state()` panics when the type was never managed. Registering the plugin is
 * what manages it; without it, Print renders the PDF and then panics before
 * opening it, and the JS promise never settles.
 */
const root = resolve(__dirname, '../..');
const libRs = readFileSync(resolve(root, 'src-tauri/src/lib.rs'), 'utf8');
const pdfRs = readFileSync(resolve(root, 'src-tauri/src/pdf_save.rs'), 'utf8');
const cargoToml = readFileSync(resolve(root, 'src-tauri/Cargo.toml'), 'utf8');

describe('opener plugin registration', () => {
  it('declares tauri-plugin-opener as a dependency', () => {
    expect(cargoToml).toMatch(/^\s*tauri-plugin-opener\s*=/m);
  });

  it('registers tauri_plugin_opener::init() in the builder chain', () => {
    expect(libRs).toMatch(/\.plugin\(\s*tauri_plugin_opener::init\(\)\s*\)/);
  });

  it('backs every .opener() call site with the registration', () => {
    const callSites = [...libRs.matchAll(/\.opener\(\)/g)].length + [...pdfRs.matchAll(/\.opener\(\)/g)].length;
    // If this is 0 the assertion below would pass vacuously.
    expect(callSites).toBeGreaterThan(0);
    expect(libRs).toMatch(/\.plugin\(\s*tauri_plugin_opener::init\(\)\s*\)/);
  });
});

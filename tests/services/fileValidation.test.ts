import { describe, it, expect } from 'vitest';
import {
  validateFile,
  validateFileContent,
  PAYMENT_PROOF_FILE_OPTIONS,
  CASE_ATTACHMENT_FILE_OPTIONS,
} from '../../src/services/fileValidation';

/**
 * The browser MIME string is attacker-controlled (or simply empty): it is a
 * hint, never the decision. validateFileContent reads the first bytes and
 * combines them with the file extension; validateFile is the metadata-only
 * subset for callers that cannot read the file.
 */

const enc = (s: string) => new TextEncoder().encode(s);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const PDF = enc('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\n');
const HTML = enc('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG = enc('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const GIF = enc('GIF89a\x10\x00\x10\x00');

/** The slice of a File that validation needs, without relying on a DOM. */
const fakeFile = (bytes: Uint8Array, name: string, type: string, size = bytes.length) => ({
  size,
  name,
  type,
  slice: (start = 0, end = bytes.length) => ({
    arrayBuffer: async () => bytes.slice(start, end).buffer,
  }),
});

const proofOpts = PAYMENT_PROOF_FILE_OPTIONS;
const caseOpts = CASE_ATTACHMENT_FILE_OPTIONS;

describe('validateFile (metadata-only guard)', () => {
  it('accepts a small image by extension', () => {
    expect(validateFile({ size: 500_000, type: 'image/png', name: 'proof.png' }, proofOpts).ok).toBe(true);
  });

  it('accepts a small pdf by extension', () => {
    expect(validateFile({ size: 1_500_000, type: 'application/pdf', name: 'receipt.pdf' }, proofOpts).ok).toBe(true);
  });

  it('rejects a file over the size cap', () => {
    const r = validateFile({ size: 5 * 1024 * 1024, type: 'image/png', name: 'big.png' }, proofOpts);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/5\.0 MB/);
    expect(r.error).toMatch(/2 MB/);
  });

  it('rejects a disallowed type', () => {
    const r = validateFile({ size: 1000, type: 'application/zip', name: 'archive.zip' }, proofOpts);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/application\/zip/);
  });

  it('ADV-08: an empty browser MIME type does not bypass the allow-list', () => {
    // Previously accepted on the theory that the browser "reports none".
    expect(validateFile({ size: 1000, type: '', name: 'camera-capture' }, proofOpts).ok).toBe(false);
    expect(validateFile({ size: 1000, type: '', name: 'payload' }, proofOpts).ok).toBe(false);
  });

  it('ADV-08: SVG is active content and is refused even under an image/ allow-list', () => {
    const r = validateFile({ size: 1000, type: 'image/svg+xml', name: 'logo.svg' }, proofOpts);
    expect(r.ok).toBe(false);
  });
});

describe('validateFileContent (magic bytes + extension, never the browser string)', () => {
  it('accepts a real PNG and reports the sniffed MIME', async () => {
    const r = await validateFileContent(fakeFile(PNG, 'xray.png', 'image/png'), caseOpts);
    expect(r).toEqual({ ok: true, mime: 'image/png', kind: 'png' });
  });

  it('accepts a real PDF proof', async () => {
    const r = await validateFileContent(fakeFile(PDF, 'receipt.pdf', 'application/pdf'), proofOpts);
    expect(r.ok).toBe(true);
    expect(r.mime).toBe('application/pdf');
  });

  it('CASE-15: refuses an oversized file before reading it', async () => {
    const r = await validateFileContent(
      fakeFile(PNG, 'huge-scan.stl', 'model/stl', caseOpts.maxMB * 1024 * 1024 + 1),
      caseOpts
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/MB/);
  });

  it('ADV-08: refuses HTML content disguised as a PNG (magic bytes decide)', async () => {
    const r = await validateFileContent(fakeFile(HTML, 'photo.png', 'image/png'), caseOpts);
    expect(r.ok).toBe(false);
  });

  it('ADV-08: refuses SVG content disguised as a PNG', async () => {
    const r = await validateFileContent(fakeFile(SVG, 'photo.png', 'image/png'), caseOpts);
    expect(r.ok).toBe(false);
  });

  it('ADV-08: refuses a real PNG named .html (extension decides too)', async () => {
    const r = await validateFileContent(fakeFile(PNG, 'payload.html', 'image/png'), caseOpts);
    expect(r.ok).toBe(false);
  });

  it('ADV-08: refuses a content/extension mismatch', async () => {
    const r = await validateFileContent(fakeFile(JPEG, 'receipt.pdf', 'application/pdf'), proofOpts);
    expect(r.ok).toBe(false);
  });

  it('ADV-08: an empty MIME type cannot bypass the allow-list', async () => {
    expect((await validateFileContent(fakeFile(HTML, 'attachment', ''), proofOpts)).ok).toBe(false);
    expect((await validateFileContent(fakeFile(ZIP, 'attachment', ''), proofOpts)).ok).toBe(false);
    // Content that is positively identified is accepted whatever the browser said.
    const png = await validateFileContent(fakeFile(PNG, 'xray.png', ''), caseOpts);
    expect(png.ok).toBe(true);
    expect(png.mime).toBe('image/png');
  });

  it('refuses a type outside the allow-list even with a matching extension', async () => {
    const r = await validateFileContent(fakeFile(ZIP, 'report.docx', 'application/msword'), caseOpts);
    expect(r.ok).toBe(false);
  });

  it('accepts the advertised clinical scan formats by content', async () => {
    expect((await validateFileContent(fakeFile(enc('solid facet\nendsolid'), 'scan.stl', ''), caseOpts)).ok).toBe(true);
    expect((await validateFileContent(fakeFile(GIF, 'photo.gif', 'image/gif'), caseOpts)).ok).toBe(true);
  });
});

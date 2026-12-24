import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { IDBFactory } from 'fake-indexeddb';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { attachmentsRepo } from '../../src/db/repos';
import { generateDek } from '../../src/db/atRest';
import { AT_REST_MAGIC } from '../../src/db/atRest';
import {
  attachmentRowsToMirror,
  attachmentRowsToMirrorMeta,
  attachmentUrlFor,
  bytesToDataUrl,
  externalizeAttachments,
  getAttachmentBlob,
  getStoredAttachmentBlob,
  internalizeAttachments,
  pruneAttachmentBlobs,
  pruneOrphanAttachmentBlobs,
  putAttachmentBlob,
} from '../../src/db/attachmentStore';

let SQL: any;
let engine: SqliteEngine;

const FILE_BYTES = new Uint8Array(Array.from({ length: 2048 }, (_, i) => (i * 37) % 256));

function dataUrl(bytes: Uint8Array, mime = 'image/png'): string {
  return bytesToDataUrl(bytes, mime);
}

function row(id: string, entityId = 'c1', bytes = FILE_BYTES) {
  return attachmentsRepo.insert({
    id,
    entity_type: 'case',
    entity_id: entityId,
    original_filename: `${id}.png`,
    stored_filename: `${id}.png`,
    mime_type: 'image/png',
    size_bytes: bytes.length,
    checksum: null,
    description: null,
    storage_path: `cases/${entityId}/${id}`,
    data_url: dataUrl(bytes),
    uploaded_by: 'Tester',
    created_at: '2026-12-01 09:00',
  });
}

beforeEach(async () => {
  SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  (globalThis as any).indexedDB = new IDBFactory();
});

describe('attachment blob store', () => {
  it('schema 48 adds blob_ref to attachments', () => {
    expect(Number(engine.scalar('SELECT MAX(version) FROM schema_migrations'))).toBeGreaterThanOrEqual(48);
    const cols = engine.all<{ name: string }>('PRAGMA table_info(attachments)').map((c) => c.name);
    expect(cols).toContain('blob_ref');
  });

  it('externalizes inline data: row keeps only a blob_ref and the database shrinks', async () => {
    const big = new Uint8Array(64 * 1024).fill(7);
    row('a1', 'c1', big);
    row('a2', 'c2', big); // same bytes: one stored blob
    const before = engine.export().length;

    const result = await externalizeAttachments(engine, { dek: null });
    expect(result.moved).toBe(2);
    expect(result.failed).toBe(0);

    const rows = attachmentsRepo.all();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.data_url).toBeNull();
      expect(r.blob_ref).toMatch(/^[0-9a-f]{64}$/);
      expect(r.checksum).toBe(r.blob_ref);
    }
    // identical files share one blob
    expect(rows[0].blob_ref).toBe(rows[1].blob_ref);
    expect(await getAttachmentBlob(rows[0].blob_ref!, null)).toEqual(big);
    expect(engine.export().length).toBeLessThan(before);

    // Second run is a no-op (resumable / idempotent)
    const again = await externalizeAttachments(engine, { dek: null });
    expect(again.moved).toBe(0);
  });

  it('hydrates external rows back into data URLs, and reports a missing blob', async () => {
    row('a1', 'c1');
    await externalizeAttachments(engine, { dek: null });
    const rows = attachmentsRepo.all();

    const loaded = await attachmentRowsToMirror(rows, { dek: null });
    expect(loaded.missing).toBe(0);
    expect(loaded.map.c1).toHaveLength(1);
    expect(loaded.map.c1[0].blob_ref).toBe(rows[0].blob_ref);
    expect(loaded.map.c1[0].file_url).toBe(dataUrl(FILE_BYTES));

    // Remove the blob: the row stays, the file is flagged missing, never dropped
    await pruneAttachmentBlobs(new Set());
    const after = await attachmentRowsToMirror(rows, { dek: null });
    expect(after.missing).toBe(1);
    expect(after.map.c1[0].filename).toBe('a1.png');
    expect(after.map.c1[0].file_url).toBe('');
  });

  it('metadata mirror loads no blob bytes; the URL resolves on demand', async () => {
    row('a1', 'c1');
    await externalizeAttachments(engine, { dek: null });
    const rows = attachmentsRepo.all();

    const map = attachmentRowsToMirrorMeta(rows);
    expect(map.c1).toHaveLength(1);
    expect(map.c1[0].filename).toBe('a1.png');
    expect(map.c1[0].blob_ref).toBe(rows[0].blob_ref);
    expect(map.c1[0].file_url).toBe(''); // no bytes in React state

    const url = await attachmentUrlFor(rows[0].blob_ref!, 'image/png', { dek: null });
    expect(url).toBe(dataUrl(FILE_BYTES));
    expect(await attachmentUrlFor('missing-ref', 'image/png', { dek: null })).toBeNull();
  });

  it('keeps legacy inline rows readable when the blob store is absent', async () => {
    row('legacy', 'c1');
    (globalThis as any).indexedDB = undefined;
    const result = await externalizeAttachments(engine, { dek: null });
    expect(result.moved).toBe(0);
    const rows = attachmentsRepo.all();
    expect(rows[0].data_url).toContain('data:image/png;base64,');
    const loaded = await attachmentRowsToMirror(rows, { dek: null });
    expect(loaded.map.c1[0].file_url).toBe(rows[0].data_url);
  });

  it('seals blobs with the session key and needs the same key to read them', async () => {
    const dek = await generateDek();
    row('a1', 'c1');
    const result = await externalizeAttachments(engine, { dek });
    expect(result.moved).toBe(1);
    const ref = attachmentsRepo.all()[0].blob_ref!;

    const stored = await getStoredAttachmentBlob(ref);
    expect(stored?.sealed).toBe(true);
    expect(String.fromCharCode(...stored!.bytes.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);

    expect(await getAttachmentBlob(ref, null)).toBeNull();
    expect(await getAttachmentBlob(ref, await generateDek())).toBeNull(); // wrong key
    expect(await getAttachmentBlob(ref, dek)).toEqual(FILE_BYTES);

    const withKey = await attachmentRowsToMirror(attachmentsRepo.all(), { dek });
    expect(withKey.missing).toBe(0);
    expect(withKey.map.c1[0].file_url).toBe(dataUrl(FILE_BYTES));
  });

  it('uploads store a blob and return its hash', async () => {
    const hash = await putAttachmentBlob(FILE_BYTES, null);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await getAttachmentBlob(hash, null)).toEqual(FILE_BYTES);
  });

  it('reverse migration copies bytes back into data_url', async () => {
    row('a1', 'c1');
    await externalizeAttachments(engine, { dek: null });
    const reversed = await internalizeAttachments(engine, { dek: null });
    expect(reversed.restored).toBe(1);
    expect(reversed.missing).toBe(0);
    const back = attachmentsRepo.all()[0];
    expect(back.blob_ref).toBeNull();
    expect(back.data_url).toBe(dataUrl(FILE_BYTES));
    expect(engine.scalar("SELECT value FROM app_meta WHERE key = 'attachments_externalized_at'")).toBeFalsy();
  });

  it('garbage collection removes only unreferenced blobs', async () => {
    row('a1', 'c1');
    await externalizeAttachments(engine, { dek: null });
    const ref = attachmentsRepo.all()[0].blob_ref!;
    expect(await pruneOrphanAttachmentBlobs(engine)).toBe(0);
    expect(await getAttachmentBlob(ref, null)).toEqual(FILE_BYTES);

    attachmentsRepo.delete('a1');
    expect(await pruneOrphanAttachmentBlobs(engine)).toBe(1);
    expect(await getAttachmentBlob(ref, null)).toBeNull();
  });
});

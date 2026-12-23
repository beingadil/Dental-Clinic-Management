import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { IDBFactory } from 'fake-indexeddb';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase, getDatabase } from '../../src/db/core';
import { attachmentsRepo } from '../../src/db/repos';
import {
  bytesToDataUrl,
  externalizeAttachments,
  getAttachmentBlob,
} from '../../src/db/attachmentStore';
import {
  BACKUP_FORMAT_VERSION,
  applyRestoredBytes,
  createBackup,
  validateBackup,
  verifyBackupReadOnly,
  type BackupPackage,
} from '../../src/services/backupService';

vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => null,
  adoptDek: () => {},
}));

let SQL: any;

const FILE_BYTES = new Uint8Array(Array.from({ length: 4096 }, (_, i) => (i * 13) % 256));

function factory(sql: any) {
  return async (bytes: Uint8Array) => {
    const e = await SqliteEngine.create(sql, bytes);
    e.migrate();
    setDatabase(e);
    return e;
  };
}

async function engineWithExternalAttachment(): Promise<{ engine: SqliteEngine; ref: string }> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  attachmentsRepo.insert({
    id: 'att-1',
    entity_type: 'case',
    entity_id: 'c1',
    original_filename: 'scan.png',
    stored_filename: 'scan.png',
    mime_type: 'image/png',
    size_bytes: FILE_BYTES.length,
    checksum: null,
    description: null,
    storage_path: 'cases/c1/att-1',
    data_url: bytesToDataUrl(FILE_BYTES, 'image/png'),
    uploaded_by: 'Tester',
    created_at: '2026-12-01 09:00',
  });
  const result = await externalizeAttachments(engine, { dek: null });
  expect(result.moved).toBe(1);
  return { engine, ref: attachmentsRepo.all()[0].blob_ref! };
}

beforeAll(async () => {
  SQL = await initSqlJs();
});

beforeEach(() => {
  (globalThis as any).localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  (globalThis as any).indexedDB = new IDBFactory();
});

describe('backup format v3 with attachment blobs', () => {
  it('carries the blobs, verifies them, and restores them into the blob store', async () => {
    const { ref } = await engineWithExternalAttachment();
    const pkg = await createBackup('with files');

    expect(BACKUP_FORMAT_VERSION).toBe(3);
    expect(pkg.manifest.format_version).toBe(3);
    expect(pkg.manifest.attachments_included).toBe(true);
    expect(pkg.blobs?.[ref]).toBeTruthy();
    expect(pkg.manifest.blobs_total_bytes).toBeGreaterThan(0);


    expect((await validateBackup(pkg)).ok).toBe(true);
    expect((await verifyBackupReadOnly(pkg)).ok).toBe(true);

    // Restore into a fresh blob store that has no blobs
    (globalThis as any).indexedDB = new IDBFactory();
    expect(await getAttachmentBlob(ref, null)).toBeNull();

    const outcome = await applyRestoredBytes(pkg, factory(SQL));
    expect(outcome.ok).toBe(true);
    expect(outcome.attachmentsRestored).toBe(1);
    expect(outcome.attachmentsMissing).toBe(0);
    expect(await getAttachmentBlob(ref, null)).toEqual(FILE_BYTES);
    expect(getDatabase().all('SELECT blob_ref FROM attachments')[0].blob_ref).toBe(ref);
  });

  it('a backup without attachments is smaller and warns on restore', async () => {
    const { ref } = await engineWithExternalAttachment();
    const full = await createBackup('full');
    const light = await createBackup('no files', { includeAttachments: false });

    expect(light.blobs).toBeUndefined();
    expect(light.manifest.attachments_included).toBe(false);
    expect(JSON.stringify(light).length).toBeLessThan(JSON.stringify(full).length);
    expect(full.manifest.content_hash).not.toBe(light.manifest.content_hash);

    const verdict = await validateBackup(light);
    expect(verdict.errors).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.warnings.join(' ')).toMatch(/without attachment files/i);
    expect((await verifyBackupReadOnly(light)).ok).toBe(true);

    // Restoring it keeps the metadata row and reports the missing file
    (globalThis as any).indexedDB = new IDBFactory();
    const outcome = await applyRestoredBytes(light, factory(SQL));
    expect(outcome.ok).toBe(true);
    expect(outcome.attachmentsMissing).toBe(1);
    expect(await getAttachmentBlob(ref, null)).toBeNull();
    expect(getDatabase().rowCount('attachments')).toBe(1);
  });

  it('rejects a damaged or malformed attachment section', async () => {
    const { ref } = await engineWithExternalAttachment();
    const pkg = await createBackup('full');

    const tampered: BackupPackage = {
      ...pkg,
      blobs: { ...pkg.blobs, [ref]: bytesToDataUrl(new Uint8Array([1, 2, 3]), 'application/octet-stream').split(',')[1] },
    };
    const badChecksum = await verifyBackupReadOnly(tampered);
    expect(badChecksum.ok).toBe(false);
    expect(badChecksum.detail).toMatch(/checksum/i);

    const malformed: BackupPackage = { ...pkg, blobs: { nothex: 'AAAA' } };
    expect((await validateBackup(malformed)).ok).toBe(false);
  });

  it('old v2 packages without a blobs section still restore', async () => {
    const { ref } = await engineWithExternalAttachment();
    const pkg = await createBackup('full');
    const legacy: BackupPackage = {
      manifest: { ...pkg.manifest, format_version: 2, attachments_included: undefined, blobs_total_bytes: undefined },
      database_b64: pkg.database_b64,
    };
    const legacyVerdict = await validateBackup(legacy);
    expect(legacyVerdict.errors).toEqual([]);
    expect(legacyVerdict.ok).toBe(true);
    (globalThis as any).indexedDB = new IDBFactory();
    const outcome = await applyRestoredBytes(legacy, factory(SQL));
    expect(outcome.ok).toBe(true);
    expect(outcome.attachmentsMissing).toBe(1);
    expect(await getAttachmentBlob(ref, null)).toBeNull();
  });
});

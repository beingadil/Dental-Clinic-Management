/**
 * @vitest-environment jsdom
 *
 * Off-main-thread snapshot sealing (§2.3).
 *
 * The AES-GCM envelope must produce byte-identical results in the worker and
 * on the main thread, and the worker path must degrade to main-thread crypto
 * on every failure (no Worker, constructor error, worker error, timeout) so a
 * save can never be lost because the off-thread hop was unavailable.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { generateDek, encryptSnapshot, decryptSnapshot, isEncryptedSnapshot } from '../../src/db/atRest';
import {
  decryptSnapshotOffThread,
  encryptSnapshotOffThread,
  _resetAtRestWorkerForTest,
} from '../../src/db/atRestWorkerClient';

const bytes = new TextEncoder().encode('SQLite format 3\0 the real database');

type FakeReply = { id: number; ok: boolean; bytes: ArrayBuffer | null; error?: string };

class FakeWorker {
  static instances: FakeWorker[] = [];
  static failOnPost = false;
  static failDecrypt = false;
  onmessage: ((ev: { data: FakeReply }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessageerror: ((ev: unknown) => void) | null = null;
  terminated = false;
  posted: Array<{ id: number; op: string }> = [];

  constructor(public url: URL, public options?: unknown) {
    FakeWorker.instances.push(this);
  }

  postMessage(msg: { id: number; op: 'encrypt' | 'decrypt'; bytes: ArrayBuffer; key: CryptoKey }): void {
    this.posted.push({ id: msg.id, op: msg.op });
    if (FakeWorker.failOnPost) {
      setTimeout(() => this.onerror?.(new Error('worker crashed')), 0);
      return;
    }
    setTimeout(async () => {
      try {
        if (msg.op === 'encrypt') {
          const out = await encryptSnapshot(new Uint8Array(msg.bytes), msg.key);
          const copy = new Uint8Array(out);
          this.onmessage?.({ data: { id: msg.id, ok: true, bytes: copy.buffer } });
          return;
        }
        if (FakeWorker.failDecrypt) {
          this.onmessage?.({ data: { id: msg.id, ok: true, bytes: null } });
          return;
        }
        const out = await decryptSnapshot(new Uint8Array(msg.bytes), msg.key);
        const reply: FakeReply = out
          ? { id: msg.id, ok: true, bytes: new Uint8Array(out).buffer }
          : { id: msg.id, ok: true, bytes: null };
        this.onmessage?.({ data: reply });
      } catch (err) {
        this.onmessage?.({
          data: { id: msg.id, ok: false, bytes: null, error: err instanceof Error ? err.message : String(err) },
        });
      }
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }
}

const setWorker = (value: unknown): void => {
  (globalThis as { Worker?: unknown }).Worker = value;
};

let originalWorker: unknown;

beforeEach(() => {
  originalWorker = (globalThis as { Worker?: unknown }).Worker;
  FakeWorker.instances = [];
  FakeWorker.failOnPost = false;
  FakeWorker.failDecrypt = false;
  _resetAtRestWorkerForTest();
});

afterEach(() => {
  _resetAtRestWorkerForTest();
  setWorker(originalWorker);
});

describe('atRestWorkerClient', () => {
  it('falls back to main-thread crypto when Worker is unavailable', async () => {
    setWorker(undefined);
    const dek = await generateDek();
    const sealed = await encryptSnapshotOffThread(bytes, dek);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(Array.from((await decryptSnapshotOffThread(sealed, dek))!)).toEqual(Array.from(bytes));
  });

  it('does the round trip through the worker when one is available', async () => {
    setWorker(FakeWorker);
    const dek = await generateDek();
    const sealed = await encryptSnapshotOffThread(bytes, dek);
    expect(FakeWorker.instances).toHaveLength(1);
    expect(FakeWorker.instances[0].posted).toEqual([{ id: 1, op: 'encrypt' }]);
    expect(isEncryptedSnapshot(sealed)).toBe(true);

    const opened = await decryptSnapshotOffThread(sealed, dek);
    expect(opened).not.toBeNull();
    expect(Array.from(opened!)).toEqual(Array.from(bytes));
    expect(FakeWorker.instances[0].posted).toEqual([
      { id: 1, op: 'encrypt' },
      { id: 2, op: 'decrypt' },
    ]);
    // All hopped through the same worker (no second Worker was spawned).
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it('returns null for a wrong key, like the main-thread decrypt', async () => {
    setWorker(FakeWorker);
    const sealed = await encryptSnapshotOffThread(bytes, await generateDek());
    expect(await decryptSnapshotOffThread(sealed, await generateDek())).toBeNull();
  });

  it('returns null for bytes that are not an envelope', async () => {
    setWorker(FakeWorker);
    const dek = await generateDek();
    expect(await decryptSnapshotOffThread(bytes, dek)).toBeNull();
  });

  it('falls back to the main thread after a worker error and stays off it', async () => {
    setWorker(FakeWorker);
    FakeWorker.failOnPost = true;
    const dek = await generateDek();
    const sealed = await encryptSnapshotOffThread(bytes, dek);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(FakeWorker.instances[0].terminated).toBe(true);

    // A second call must not spawn a new worker; it goes straight to the
    // main-thread implementation.
    const sealedAgain = await encryptSnapshotOffThread(bytes, dek);
    expect(isEncryptedSnapshot(sealedAgain)).toBe(true);
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it('falls back when the Worker constructor throws', async () => {
    setWorker(class {
      constructor() {
        throw new Error('blocked by CSP');
      }
    });
    const dek = await generateDek();
    const sealed = await encryptSnapshotOffThread(bytes, dek);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(Array.from((await decryptSnapshotOffThread(sealed, dek))!)).toEqual(Array.from(bytes));
  });
});

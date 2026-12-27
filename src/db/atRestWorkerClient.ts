/**
 * Main-thread client for the at-rest sealing worker (§2.3).
 *
 * Offloads AES-GCM snapshot seal/open to a Web Worker when available.
 * Falls back to main-thread crypto on any failure (missing Worker, CSP,
 * structured-clone issues) so behavior is identical.
 */
import { decryptSnapshot, encryptSnapshot } from './atRest';

type Pending = { resolve: (v: Uint8Array | null) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> };

type WorkerReply = { id: number; ok: boolean; bytes?: ArrayBuffer | null; error?: string };

let worker: Worker | null = null;
let workerBroken = false;
let seq = 0;
const pending = new Map<number, Pending>();
const TIMEOUT_MS = 120_000;

function killWorker(reason?: unknown): void {
  if (worker) {
    try { worker.terminate(); } catch { /* ignore */ }
  }
  worker = null;
  workerBroken = true;
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(id);
    p.reject(reason ?? new Error('at-rest worker unavailable'));
  }
}

function getWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  if (typeof Worker === 'undefined') { workerBroken = true; return null; }
  try {
    const w = new Worker(new URL('./atRestWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<WorkerReply>) => {
      const msg = ev.data;
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (!msg.ok) { p.resolve(null); return; }
      p.resolve(msg.bytes ? new Uint8Array(msg.bytes) : null);
    };
    w.onerror = (err) => { killWorker(err); };
    w.onmessageerror = (err) => { killWorker(err); };
    worker = w;
    return w;
  } catch {
    workerBroken = true;
    return null;
  }
}

function callWorker(op: 'encrypt' | 'decrypt', bytes: Uint8Array, key: CryptoKey): Promise<Uint8Array | null> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('no worker'));
  return new Promise<Uint8Array | null>((resolve, reject) => {
    const id = ++seq;
    // Copy into a transferable buffer (caller may keep using original).
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const timer = setTimeout(() => {
      // A stuck worker must not poison later saves: terminate it and fall back
      // to main-thread crypto for this call and every later one.
      killWorker(new Error('at-rest worker timeout'));
    }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      w.postMessage({ id, op, bytes: buf, key }, [buf]);
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
}

export async function encryptSnapshotOffThread(bytes: Uint8Array, dek: CryptoKey): Promise<Uint8Array> {
  try {
    const out = await callWorker('encrypt', bytes, dek);
    if (out) return out;
  } catch {
    // fall back to main thread
  }
  return encryptSnapshot(bytes, dek);
}

export async function decryptSnapshotOffThread(file: Uint8Array, dek: CryptoKey): Promise<Uint8Array | null> {
  try {
    const out = await callWorker('decrypt', file, dek);
    if (out) return out;
    // worker returned null => decrypt failed (wrong key/corrupt); don't silently
    // re-run on main thread with different semantics, but main thread has same logic.
    // Return null to match decryptSnapshot contract.
    // (If it was a worker crash we would have thrown and fallen back.)
    return null;
  } catch {
    return decryptSnapshot(file, dek);
  }
}

/** For tests: reset worker state. */
export function _resetAtRestWorkerForTest(): void {
  killWorker();
  workerBroken = false;
  seq = 0;
}

/**
 * Web Worker for AES-GCM snapshot sealing/opening (§2.3).
 * Runs encrypt/decrypt off the main thread; falls back to main-thread in
 * atRestWorkerClient when workers are unavailable.
 */
type Req =
  | { id: number; op: 'encrypt'; bytes: ArrayBuffer; key: CryptoKey }
  | { id: number; op: 'decrypt'; bytes: ArrayBuffer; key: CryptoKey };

const AT_REST_MAGIC = 'DENTALDB1';
const MAGIC = new TextEncoder().encode(AT_REST_MAGIC);

const isEncrypted = (bytes: Uint8Array): boolean =>
  bytes.length > MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);

self.onmessage = async (ev: MessageEvent<Req>) => {
  const msg = ev.data;
  try {
    if (msg.op === 'encrypt') {
      const bytes = new Uint8Array(msg.bytes);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, msg.key, bytes as unknown as BufferSource);
      const out = new Uint8Array(MAGIC.length + iv.length + sealed.byteLength);
      out.set(MAGIC);
      out.set(iv, MAGIC.length);
      out.set(new Uint8Array(sealed), MAGIC.length + iv.length);
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, bytes: out.buffer }, [out.buffer]);
      return;
    }
    // decrypt: match decryptSnapshot's contract - null when the bytes are
    // not our envelope or the key does not open them.
    const file = new Uint8Array(msg.bytes);
    if (!isEncrypted(file)) {
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, bytes: null });
      return;
    }
    try {
      const iv = file.subarray(MAGIC.length, MAGIC.length + 12);
      const raw = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        msg.key,
        file.subarray(MAGIC.length + 12) as unknown as BufferSource,
      );
      const out = new Uint8Array(raw);
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, bytes: out.buffer }, [out.buffer]);
    } catch {
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, bytes: null });
    }
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};

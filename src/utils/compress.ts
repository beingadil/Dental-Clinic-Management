/**
 * gzip helpers on the native Compression Streams API.
 *
 * Backups used to be a plain JSON file holding the base64 of the sealed
 * database: base64 alone inflates by a third, and SQLite pages are highly
 * compressible. Gzipping the sealed bytes before base64 typically shrinks a
 * backup several-fold and writes far fewer bytes to disk.
 *
 * Everything is best-effort: where the platform lacks CompressionStream the
 * bytes pass through unchanged and the manifest omits `compression`, so old
 * and new packages stay readable everywhere.
 */

const hasCompression = (): boolean =>
  typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

const pipeThrough = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> => {
  const input = new Blob([bytes as unknown as BlobPart]);
  const output = input.stream().pipeThrough(stream as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(output).arrayBuffer());
};

/** gzip the bytes; returns the original when compression is unavailable. */
export const gzipBytes = async (bytes: Uint8Array): Promise<{ bytes: Uint8Array; compressed: boolean }> => {
  if (!hasCompression() || bytes.length < 1024) return { bytes, compressed: false };
  try {
    return { bytes: await pipeThrough(bytes, new CompressionStream('gzip')), compressed: true };
  } catch {
    return { bytes, compressed: false };
  }
};

/** gunzip the bytes (no-op flag `false` returns them unchanged). */
export const gunzipBytes = async (bytes: Uint8Array, compressed: boolean): Promise<Uint8Array> => {
  if (!compressed) return bytes;
  if (!hasCompression()) throw new Error('This backup is compressed but this browser cannot decompress it.');
  try {
    return await pipeThrough(bytes, new DecompressionStream('gzip'));
  } catch (err) {
    throw new Error('The backup payload could not be decompressed — the file is corrupt or was modified.', { cause: err });
  }
};

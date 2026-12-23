/**
 * Client-side file validation for uploads persisted into SQLite (as base64
 * inside the synced row). A multi-MB proof must never reach the engine: it
 * bloats every subsequent snapshot AND every .dentalbackup export.
 *
 * CASE-15 / AUTH-08 / ADV-07 / ADV-08:
 * - the size cap is enforced before any byte is read;
 * - the type decision is made from the file's own bytes plus its extension,
 *   NEVER from `file.type` (the browser string is attacker-controlled and may
 *   be empty);
 * - active content (HTML, SVG, XML, archives) is refused no matter what the
 *   allow-list says.
 */
export interface FileValidationOptions {
  /** Maximum accepted size in megabytes. */
  maxMB: number;
  /** Accepted MIME prefixes/types, e.g. ['image/', 'application/pdf']. */
  mimeAllow: string[];
}

export interface FileValidationResult {
  ok: boolean;
  error?: string;
  /** MIME proven by the content/extension (only when ok). */
  mime?: string;
  kind?: SniffedKind;
}

/** The minimum of a File that metadata-only validation needs. */
export interface FileLike {
  size: number;
  type?: string;
  name?: string;
}

/** The minimum of a File that content validation needs (Blob.slice). */
export interface FileBlobLike extends FileLike {
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export type SniffedKind =
  | 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'pdf'
  | 'stl' | 'dicom' | 'ply' | 'obj'
  | 'html' | 'svg' | 'zip' | 'unknown';

const KIND_MIME: Record<SniffedKind, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  stl: 'model/stl',
  dicom: 'application/dicom',
  ply: 'model/ply',
  obj: 'model/obj',
  html: 'text/html',
  svg: 'image/svg+xml',
  zip: 'application/zip',
  unknown: 'application/octet-stream',
};

const KIND_EXTENSIONS: Partial<Record<SniffedKind, string[]>> = {
  png: ['png'],
  jpeg: ['jpg', 'jpeg'],
  gif: ['gif'],
  webp: ['webp'],
  bmp: ['bmp'],
  pdf: ['pdf'],
  stl: ['stl'],
  dicom: ['dcm', 'dicom'],
  ply: ['ply'],
  obj: ['obj'],
  html: ['html', 'htm', 'xhtml'],
  svg: ['svg'],
  zip: ['zip', 'docx', 'xlsx', 'jar'],
};

const EXT_KIND: Record<string, SniffedKind> = Object.fromEntries(
  Object.entries(KIND_EXTENSIONS).flatMap(([kind, exts]) => (exts || []).map((ext) => [ext, kind as SniffedKind]))
);

/** Content that can execute (or hide an executable) is never an attachment type. */
const ACTIVE_KINDS: ReadonlySet<SniffedKind> = new Set(['html', 'svg', 'zip', 'unknown']);

const SAFE_KINDS: ReadonlySet<SniffedKind> = new Set(['png', 'jpeg', 'gif', 'webp', 'bmp', 'pdf', 'stl', 'dicom', 'ply', 'obj']);

export const isActiveKind = (kind: SniffedKind) => ACTIVE_KINDS.has(kind);
export const isSafeKind = (kind: SniffedKind): boolean => SAFE_KINDS.has(kind);
export const mimeOfKind = (kind: SniffedKind) => KIND_MIME[kind];

/** Shared policy for payment proofs (2 MB, images + PDF). */
export const PAYMENT_PROOF_FILE_OPTIONS: FileValidationOptions = {
  maxMB: 2,
  mimeAllow: ['image/', 'application/pdf'],
};

/**
 * Shared policy for case attachments (5 MB). Base64 inflates by ~33% and the
 * whole row is copied into every SQLite snapshot, so the cap matters more than
 * the format list. Archives and active content are excluded by the sniffer.
 */
export const CASE_ATTACHMENT_FILE_OPTIONS: FileValidationOptions = {
  maxMB: 5,
  mimeAllow: ['image/', 'application/pdf', 'model/stl', 'application/dicom', 'model/ply', 'model/obj'],
};

const startsWith = (bytes: Uint8Array, sig: number[] | string): boolean => {
  const expected = typeof sig === 'string' ? Array.from(sig, (c) => c.charCodeAt(0)) : sig;
  if (bytes.length < expected.length) return false;
  return expected.every((b, i) => bytes[i] === b);
};

const ascii = (bytes: Uint8Array): string => String.fromCharCode(...bytes.subarray(0, 512));

/**
 * Classify a file from its first bytes (and total size for formats without a
 * magic number). Extension is deliberately not consulted here.
 */
export function sniffFileKind(head: Uint8Array, size = head.length): SniffedKind {
  if (head.length === 0) return 'unknown';

  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(head, 'GIF87a') || startsWith(head, 'GIF89a')) return 'gif';
  if (startsWith(head, 'RIFF') && head.length >= 12 && ascii(head.subarray(8, 12)) === 'WEBP') return 'webp';
  if (startsWith(head, 'BM')) return 'bmp';
  if (startsWith(head, '%PDF-')) return 'pdf';
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) return 'zip';
  if (head.length >= 132 && ascii(head.subarray(128, 132)) === 'DICM') return 'dicom';

  const text = ascii(head).replace(/^\uFEFF/, '').trimStart();
  const lower = text.toLowerCase();

  if (lower.startsWith('<svg') || (lower.startsWith('<?xml') && lower.includes('<svg'))) return 'svg';
  if (lower.startsWith('<')) return 'html';
  if (lower.startsWith('ply')) return 'ply';
  if (lower.startsWith('solid') && lower.includes('facet')) return 'stl';
  // Binary STL has no signature: 80-byte header + uint32 triangle count.
  if (size >= 84 && (size - 84) % 50 === 0) return 'stl';
  if (/^(v|vt|vn|f|o|g|s|l|p|usemtl|mtllib)\s/.test(text) || text.startsWith('mtllib ')) return 'obj';

  return 'unknown';
}

/**
 * Classify a file by its extension. Returns null when the name has no
 * extension, and 'unknown' when it has one we do not recognise.
 */
export function sniffFileName(name?: string): SniffedKind | null {
  if (!name) return null;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXT_KIND[ext] ?? 'unknown';
}

const mimeAllowed = (mime: string, options: FileValidationOptions): boolean =>
  options.mimeAllow.some((a) => {
    const allowed = a.toLowerCase();
    return allowed.endsWith('/') ? mime.startsWith(allowed) : mime === allowed;
  });

const allowedLabel = (options: FileValidationOptions) => options.mimeAllow.join(', ');

const sizeError = (file: FileLike, options: FileValidationOptions): FileValidationResult | null => {
  if (file.size > options.maxMB * 1024 * 1024) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error: `"${file.name || 'File'}" is ${mb} MB — the limit is ${options.maxMB} MB. Compress or crop the file first.`,
    };
  }
  return null;
};

const typeError = (file: FileLike, kind: SniffedKind, options: FileValidationOptions): FileValidationResult => ({
  ok: false,
  error: `"${file.name || 'File'}" is ${KIND_MIME[kind]} content — only ${allowedLabel(options)} are accepted.`,
});

/**
 * Metadata-only check for callers that cannot read the file (settings logos).
 * The extension decides; an empty or untrusted browser MIME type never widens
 * the allow-list. Use validateFileContent wherever the bytes are available.
 */
export function validateFile(file: FileLike, options: FileValidationOptions): FileValidationResult {
  const tooBig = sizeError(file, options);
  if (tooBig) return tooBig;

  // An explicit active declaration is a red flag even when the name lies.
  const declared = (file.type || '').toLowerCase();
  if (/^(text\/html|text\/xml|application\/xhtml|image\/svg|application\/javascript|text\/javascript)/.test(declared)) {
    return typeError(file, declared.startsWith('image/svg') ? 'svg' : 'html', options);
  }

  const byExt = sniffFileName(file.name);
  if (byExt === null || !isSafeKind(byExt)) {
    return typeError(file, byExt && !isSafeKind(byExt) ? byExt : 'unknown', options);
  }
  if (!mimeAllowed(KIND_MIME[byExt], options)) return typeError(file, byExt, options);
  return { ok: true, mime: KIND_MIME[byExt], kind: byExt };
}

/**
 * The real gate: reads the first 512 bytes and requires magic bytes, extension
 * and allow-list to agree. The browser's `file.type` is ignored entirely; the
 * returned `mime` is what must be stored.
 */
export async function validateFileContent(file: FileBlobLike, options: FileValidationOptions): Promise<FileValidationResult> {
  const tooBig = sizeError(file, options);
  if (tooBig) return tooBig;

  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  const magic = sniffFileKind(head, file.size);
  const byExt = sniffFileName(file.name);

  // Content first: active/unknown content is refused whatever the name says.
  if (!isSafeKind(magic)) return typeError(file, magic, options);
  // The name is a second opinion, not a source of permission.
  if (byExt !== null && !isSafeKind(byExt)) return typeError(file, byExt, options);
  if (byExt !== null && byExt !== magic) {
    const ext = file.name?.slice(file.name.lastIndexOf('.') + 1).toLowerCase() || '';
    return {
      ok: false,
      error: `"${file.name || 'File'}" has ${KIND_MIME[magic]} content but a .${ext} name — rename it to match its content.`,
    };
  }
  if (!mimeAllowed(KIND_MIME[magic], options)) return typeError(file, magic, options);

  return { ok: true, mime: KIND_MIME[magic], kind: magic };
}

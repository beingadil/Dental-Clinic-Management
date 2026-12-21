/**
 * Server-side helpers for the Jarvis dev bridge (`vite.config.ts`).
 *
 * The bridge runs only in the Vite dev-server process. Keeping its security
 * decisions here makes them testable without starting a server or touching a
 * real key file:
 *
 *   · `authorizeBridgeRequest` is the front door: loopback peer, per-run
 *     secret header, no cross-site `Sec-Fetch-Site`, JSON Content-Type and a
 *     loopback Origin for any request that carries a body.
 *   · `pinProviderBaseUrl` mirrors Rust `pinned_base_url`
 *     (`src-tauri/src/jarvis_ai.rs`): a known provider id always reaches its
 *     canonical host, whatever URL the page asked for.
 *   · `productionKeyFile` / `resolveDevKeyFile` keep the dev bridge away from
 *     the key file the installed desktop app uses; `createJarvisKeyStore`
 *     reads and writes only the path it is given.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Header the page sends and the middleware checks. */
export const BRIDGE_SECRET_HEADER = 'X-Jarvis-Bridge-Secret';

/** A fresh unguessable secret for one dev-server run. */
export const createBridgeSecret = (): string => randomBytes(32).toString('hex');

/* ── request authorization ──────────────────────────────────────────────── */

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export const isLoopbackAddress = (address?: string): boolean =>
  LOOPBACK_ADDRESSES.has(String(address || '').replace(/^\[|\]$/g, ''));

/** `http(s)://localhost|127.0.0.1|[::1]:port` only. */
export const isLoopbackOrigin = (origin?: string): boolean => {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
};

export interface BridgeRequestInfo {
  method?: string;
  origin?: string;
  contentType?: string;
  remoteAddress?: string;
  /** Value of the `X-Jarvis-Bridge-Secret` header. */
  secret?: string;
  /** Value of the browser-set `Sec-Fetch-Site` header, when present. */
  secFetchSite?: string;
}

export interface BridgeDecision {
  allow: boolean;
  status: number;
  error?: 'not_local' | 'forbidden' | 'foreign_origin' | 'unsupported_media_type';
}

const deny = (status: number, error: BridgeDecision['error']): BridgeDecision => ({ allow: false, status, error });

const secretsMatch = (provided: string, expected: string): boolean => {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * One decision for every `/__jarvis` request.
 *
 * The secret is the primary defense (a foreign page cannot read it), the
 * loopback peer and Origin checks are defense in depth, and the JSON
 * Content-Type check stops the classic cross-site `text/plain` form POST.
 */
export const authorizeBridgeRequest = (info: BridgeRequestInfo, expectedSecret: string): BridgeDecision => {
  if (!isLoopbackAddress(info.remoteAddress)) return deny(403, 'not_local');
  if (!secretsMatch(String(info.secret || ''), expectedSecret)) return deny(403, 'forbidden');

  /* `Sec-Fetch-Site` is set by the browser on every request and page script
     cannot forge it. It is the backstop for requests that carry no Origin at
     all (a no-cors GET), which the Origin rule below cannot judge. Absent
     header = a non-browser client, which still needs the secret. */
  if (String(info.secFetchSite || '').toLowerCase() === 'cross-site') return deny(403, 'foreign_origin');

  const method = String(info.method || 'GET').toUpperCase();
  const carriesBody = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (carriesBody) {
    if (!/^application\/json\b/i.test(String(info.contentType || ''))) {
      return deny(415, 'unsupported_media_type');
    }
    if (!isLoopbackOrigin(info.origin)) return deny(403, 'foreign_origin');
  } else if (info.origin && !isLoopbackOrigin(info.origin)) {
    return deny(403, 'foreign_origin');
  }

  return { allow: true, status: 200 };
};

/* ── provider host pinning ──────────────────────────────────────────────── */

/** Same canonical hosts as `pinned_base_url` in src-tauri/src/jarvis_ai.rs. */
const PINNED_PROVIDER_URLS: Record<string, string> = {
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

/**
 * The base URL a stored key may be sent to, or null when it is unusable.
 * A known id is pinned regardless of what the page requested; an unknown id
 * is the operator's own endpoint and must be https, exactly like Rust.
 */
export const pinProviderBaseUrl = (id: string, requested: string): string | null => {
  const providerId = String(id || '').trim().toLowerCase();
  const canonical = PINNED_PROVIDER_URLS[providerId];
  if (canonical) return canonical;

  const url = String(requested || '').trim().replace(/\/+$/, '');
  if (!url.startsWith('https://') || url.length > 512) return null;
  return url;
};

/* ── key file custody ───────────────────────────────────────────────────── */

export interface DevKeyPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  /** Value of JARVIS_DEV_KEY_FILE, when set. */
  requested?: string;
}

const appDataRoot = (options: DevKeyPathOptions): string => {
  const env = options.env ?? process.env;
  if (env.APPDATA) return env.APPDATA;
  const home = options.homedir ?? os.homedir();
  return (options.platform ?? process.platform) === 'darwin'
    ? path.join(home, 'Library', 'Application Support')
    : path.join(home, '.config');
};

/** The key file the installed desktop app reads. The bridge must never use it. */
export const productionKeyFile = (options: DevKeyPathOptions = {}): string =>
  path.join(appDataRoot(options), 'pk.dentalsolutions.app', 'jarvis-ai.json');

/** The bridge's own file, so a dev key can never overwrite the installed one. */
export const defaultDevKeyFile = (options: DevKeyPathOptions = {}): string =>
  path.join(appDataRoot(options), 'pk.dentalsolutions.app-dev', 'jarvis-ai.json');

const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean => {
  const normalize = (value: string): string => path.resolve(value).replace(/[\\/]+$/, '');
  return platform === 'win32'
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b);
};

/**
 * Resolve JARVIS_DEV_KEY_FILE (or the dev default). Null means "refuse to
 * start the bridge": the requested path is the production key file.
 */
export const resolveDevKeyFile = (options: DevKeyPathOptions = {}): string | null => {
  const platform = options.platform ?? process.platform;
  const requested = String(options.requested || '').trim();
  const file = path.resolve(requested || defaultDevKeyFile(options));
  if (samePath(file, productionKeyFile(options), platform)) return null;
  return file;
};

export interface JarvisKeyStore {
  file: string;
  /** The whole file, so a write keeps fields the bridge does not own. */
  readFile(): Record<string, any>;
  readKeys(): Record<string, string>;
  /** Store (or clear, with an empty key) one provider key. Returns what is present. */
  saveKey(providerId: string, key: string): string[];
}

/** Reads and writes exactly `file` - the caller decides which file that is. */
export const createJarvisKeyStore = (file: string): JarvisKeyStore => {
  const readFile = (): Record<string, any> => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const readKeys = (): Record<string, string> => {
    const parsed = readFile();
    return parsed.keys && typeof parsed.keys === 'object' ? parsed.keys as Record<string, string> : {};
  };

  const saveKey = (providerId: string, key: string): string[] => {
    const current = readFile();
    const keys: Record<string, string> = { ...(current.keys || {}) };
    if (key) keys[providerId] = key;
    else delete keys[providerId];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...current, keys }, null, 2), 'utf8');
    return Object.keys(keys);
  };

  return { file, readFile, readKeys, saveKey };
};

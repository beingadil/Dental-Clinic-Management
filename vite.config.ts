import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';
import pkg from './package.json';
import {
  BRIDGE_SECRET_HEADER,
  authorizeBridgeRequest,
  createBridgeSecret,
  createJarvisKeyStore,
  pinProviderBaseUrl,
  resolveDevKeyFile,
} from './scripts/jarvisDevBridgeServer';

/**
 * Dev-only bridge to the model, for testing the assistant in a browser preview.
 *
 * The desktop shell performs model calls in Rust (`src-tauri/src/jarvis_ai.rs`),
 * where the key lives; a browser has no IPC, so the assistant would answer
 * offline only. This middleware runs in the **dev server process** — never in a
 * build (`apply: 'serve'`) — reads a **dev-only** key file
 * (`JARVIS_DEV_KEY_FILE`, default `pk.dentalsolutions.app-dev`) and forwards
 * chat/transcription to the provider. It never reads or writes the installed
 * app's key file. The key is never sent to the page, never enters the bundle,
 * and never appears in a response body. A key typed in Settings → Jarvis AI is
 * saved to the dev file, so the save/replace/clear flow can be exercised
 * without building the shell.
 *
 * Every request must carry the per-run secret header (`__JARVIS_BRIDGE_SECRET__`
 * is injected into the page in dev), come from loopback, and - for bodies - be
 * `application/json` with a loopback Origin. Provider hosts are pinned by id,
 * exactly like Rust `pinned_base_url`, so a page-supplied `baseUrl` can never
 * receive a stored key.
 */

/** Groq's fixed transcription endpoint - never built from page input. */
const GROQ_STT = 'https://api.groq.com/openai/v1/audio/transcriptions';

const headerValue = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

const readJsonBody = (req: import('node:http').IncomingMessage): Promise<Record<string, any>> =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });

const sendJson = (res: import('node:http').ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
};

/**
 * Structured code first, then the HTTP status, then the message — the same
 * order `classify_failure` uses in src-tauri/src/jarvis_ai.rs. A 400 is only a
 * model problem when the provider's own code says so; prose changes, codes do
 * not.
 */
const providerErrorFrom = (status: number, raw: string): { error: string; detail: string | null } => {
  let parsed: any = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const code = String(parsed?.error?.code || parsed?.error?.type || parsed?.code || parsed?.type || '').toLowerCase();
  const BY_CODE: Record<string, string> = {
    model_not_found: 'invalid_model', model_not_available: 'invalid_model',
    model_decommissioned: 'invalid_model', invalid_model: 'invalid_model',
    rate_limit_exceeded: 'rate_limited', rate_limit_error: 'rate_limited',
    rate_limited: 'rate_limited', too_many_requests: 'rate_limited',
    invalid_api_key: 'invalid_key', invalid_authentication: 'invalid_key',
    authentication_error: 'invalid_key', unauthorized: 'invalid_key',
    permission_denied: 'invalid_key',
    insufficient_quota: 'insufficient_credit', insufficient_credit: 'insufficient_credit',
    payment_required: 'insufficient_credit', billing_hard_limit_reached: 'insufficient_credit',
    invalid_request_error: 'bad_request', invalid_request: 'bad_request',
    bad_request: 'bad_request', context_length_exceeded: 'bad_request',
  };
  const byStatus = status === 401 || status === 403 ? 'invalid_key'
    : status === 402 ? 'insufficient_credit'
      : status === 429 || status === 413 ? 'rate_limited'
        : status >= 500 ? 'server_error'
          : '';
  const error = BY_CODE[code] || byStatus
    || (/model/i.test(raw) && /does not exist|not found|decommission|not supported|no access/i.test(raw) ? 'invalid_model' : 'bad_request');
  const detail = String(parsed?.error?.message || '').slice(0, 240) || raw.trim().slice(0, 240) || null;
  return { error, detail };
};

const jarvisDevBridge = (options: { secret: string; keyFile: string | null }): Plugin => ({
  name: 'jarvis-dev-bridge',
  apply: 'serve',
  configureServer(server) {
    if (!options.keyFile) {
      // JARVIS_DEV_KEY_FILE resolved to the production key file: refuse to run.
      server.config.logger.error(
        '[jarvis-dev-bridge] JARVIS_DEV_KEY_FILE points at the production key file; the bridge is disabled.',
      );
      return;
    }
    const keyStore = createJarvisKeyStore(options.keyFile);
    server.middlewares.use('/__jarvis', (req, res, next) => {
      const decision = authorizeBridgeRequest(
        {
          method: req.method,
          origin: headerValue(req.headers.origin),
          contentType: headerValue(req.headers['content-type']),
          remoteAddress: req.socket?.remoteAddress,
          secret: headerValue(req.headers[BRIDGE_SECRET_HEADER.toLowerCase()]),
          secFetchSite: headerValue(req.headers['sec-fetch-site']),
        },
        options.secret,
      );
      if (!decision.allow) { sendJson(res, decision.status, { error: decision.error }); return; }
      const route = (req.url || '/').split('?')[0];

      // Presence only — the same contract the Rust command exposes.
      if (route === '/keys' && req.method === 'GET') {
        sendJson(res, 200, Object.keys(keyStore.readKeys()));
        return;
      }

      // Save or clear a provider key, as Settings → Jarvis AI does in the shell.
      if (route === '/keys' && req.method === 'POST') {
        void (async () => {
          const body = await readJsonBody(req).catch(() => null);
          const providerId = String(body?.providerId || '').trim().toLowerCase();
          const key = typeof body?.key === 'string' ? body.key.trim() : '';
          if (!/^[a-z0-9_-]{2,32}$/.test(providerId)) {
            sendJson(res, 400, { error: 'invalid_request' });
            return;
          }
          sendJson(res, 200, keyStore.saveKey(providerId, key));
        })();
        return;
      }

      // Which models the saved key can use — the picker's source of truth.
      if (route === '/models' && req.method === 'POST') {
        void (async () => {
          const keys = keyStore.readKeys();
          const body = await readJsonBody(req).catch(() => null);
          const id = String(body?.providerId || '').toLowerCase();
          const key = keys[id];
          // The page's baseUrl is only a hint for a custom provider; a known id is pinned.
          const baseUrl = pinProviderBaseUrl(id, String(body?.baseUrl || ''));
          if (!body || !key || !baseUrl) {
            sendJson(res, 200, { models: [], error: 'invalid_key' });
            return;
          }
          try {
            const upstream = await fetch(`${baseUrl}/models`, {
              headers: { ...(body.extraHeaders || {}), Authorization: `Bearer ${key}` },
              signal: AbortSignal.timeout(15000),
            });
            const raw = await upstream.text();
            if (!upstream.ok) {
              const { error, detail } = providerErrorFrom(upstream.status, raw);
              sendJson(res, 200, { models: [], error, detail });
              return;
            }
            const payload = JSON.parse(raw);
            const ids: string[] = (Array.isArray(payload?.data) ? payload.data : [])
              .map((row: any) => String(row?.id || '').trim())
              .filter((m: string) => m && !/whisper|tts|guard|embed|rerank/i.test(m));
            sendJson(res, 200, { models: [...new Set(ids)].sort(), error: null });
          } catch {
            sendJson(res, 200, { models: [], error: 'network_error' });
          }
        })();
        return;
      }

      if (route === '/chat' && req.method === 'POST') {
        void (async () => {
          const keys = keyStore.readKeys();
          const body = await readJsonBody(req).catch(() => null);
          if (!body) { sendJson(res, 400, { error: 'invalid_request' }); return; }
          const providers = Array.isArray(body.providers) ? body.providers : [];
          for (const provider of providers) {
            const id = String(provider?.id || '').toLowerCase();
            const key = keys[id];
            // Pin by id: the page cannot point a stored key at its own host.
            const baseUrl = pinProviderBaseUrl(id, String(provider?.baseUrl || ''));
            if (!key || !baseUrl) continue;
            try {
              const upstream = await fetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                  ...(provider.extraHeaders || {}),
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${key}`,
                },
                body: JSON.stringify({
                  model: provider.model || 'openai/gpt-oss-120b',
                  messages: body.messages || [],
                  ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
                  ...(body.toolChoice ? { tool_choice: body.toolChoice } : {}),
                  ...(body.maxTokens ? { max_tokens: body.maxTokens } : {}),
                  ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
                }),
                signal: AbortSignal.timeout(Math.max(3000, Number(body.timeoutMs) || 15000)),
              });
              const raw = await upstream.text();
              if (!upstream.ok) {
                const { error, detail } = providerErrorFrom(upstream.status, raw);
                sendJson(res, 200, {
                  content: null, tool_calls: null,
                  provider: provider.id, provider_name: provider.name || provider.id, error, detail,
                });
                return;
              }
              const payload = JSON.parse(raw);
              const message = payload?.choices?.[0]?.message ?? {};
              sendJson(res, 200, {
                content: message.content ?? null,
                tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls : null,
                provider: provider.id,
                provider_name: provider.name || provider.id,
                error: null,
              });
              return;
            } catch {
              /* try the next provider */
            }
          }
          sendJson(res, 200, {
            content: null, tool_calls: null, provider: 'none', provider_name: 'none', error: 'invalid_key',
          });
        })();
        return;
      }

      if (route === '/transcribe' && req.method === 'POST') {
        void (async () => {
          const key = keyStore.readKeys().groq;
          const body = await readJsonBody(req).catch(() => null);
          if (!key || !body) { sendJson(res, 200, { text: null }); return; }
          try {
            const audio = Buffer.from(String(body.audioB64 || ''), 'base64');
            const form = new FormData();
            form.append('model', 'whisper-large-v3');
            form.append('file', new Blob([new Uint8Array(audio)], { type: String(body.mime || 'audio/webm') }), 'clip.webm');
            const upstream = await fetch(GROQ_STT, {
              method: 'POST',
              headers: { Authorization: `Bearer ${key}` },
              body: form,
              signal: AbortSignal.timeout(30000),
            });
            if (!upstream.ok) { sendJson(res, 200, { text: null }); return; }
            const payload = await upstream.json() as { text?: string };
            sendJson(res, 200, { text: payload.text ?? null });
          } catch {
            sendJson(res, 200, { text: null });
          }
        })();
        return;
      }

      next();
    });
  },
});

export default defineConfig(({ command }) => {
  // Per-run secret: the page learns it from the dev-only define below, a
  // foreign page cannot read it. Regenerated whenever the dev server restarts.
  const bridgeSecret = createBridgeSecret();
  // JARVIS_DEV_KEY_FILE may point anywhere except the production key file;
  // null means it pointed there and the bridge refuses to run.
  const devKeyFile = resolveDevKeyFile({ requested: process.env.JARVIS_DEV_KEY_FILE });
  const isServe = command === 'serve';
  return {
    // Public base path. '/' for the default build and the desktop shell;
    // set to '/<repo>/' for a GitHub Pages project site, which serves the
    // app from a subpath. Every emitted asset URL is rewritten from this,
    // and `import.meta.env.BASE_URL` is the same value at runtime.
    base: process.env.PUBLIC_BASE_PATH || '/',
    // Single source of truth for the app version: injected from package.json
    // at build time. A hardcoded duplicate previously drifted (stuck at
    // 2.10.0) and put already-updated installs into an endless update loop.
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      // Dev only: the bridge secret the page must send. Never defined in a build.
      ...(isServe ? { __JARVIS_BRIDGE_SECRET__: JSON.stringify(bridgeSecret) } : {}),
    },
    plugins: [react(), tailwindcss(), jarvisDevBridge({ secret: bridgeSecret, keyFile: devKeyFile })],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      // Production hardening: never ship source maps (they leak source) and keep
      // the minifier explicit so a config edit cannot silently disable it.
      sourcemap: false,
      minify: 'esbuild',
      rollupOptions: {
        output: {
          // Split heavyweight vendors out of the main bundle so the app shell
          // (and its cache fingerprint) stays small; libs are cached by the
          // browser/WebView across deploys since they change less often.
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            // React core must stay together (react-dom depends on internals).
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react-core';
            // Charting stack (recharts pulls the d3 family with it).
            if (/[\\/]node_modules[\\/](recharts|d3-[a-z-]+|victory-vendor|internmap|decimal\.js|eventemitter3)[\\/]/.test(id)) return 'charts';
            if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) return 'icons';
            if (/[\\/]node_modules[\\/]sql\.js[\\/]/.test(id)) return 'db-engine';
            return undefined;
          },
        },
      },
    },
    server: {
      // Bind loopback explicitly: the dev bridge can spend the operator's key,
      // so a default 0.0.0.0 bind would expose it to the LAN.
      host: '127.0.0.1',
      // Preview tunnels (Arena's e2b.app host) are not loopback; allow that
      // host family so the proxied preview can load. Local binding is unchanged.
      allowedHosts: ['.e2b.app'],
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      // Never watch the Rust build tree: on Windows, chokidar hits EBUSY trying
      // to watch .dll/.exe files that cargo is actively writing, which kills
      // the dev server mid `tauri dev`.
      watch: process.env.DISABLE_HMR === 'true' ? null : { ignored: ['**/src-tauri/target/**'] },
    },
  };
});

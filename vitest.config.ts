import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

/**
 * Test configuration.
 *
 * The suite previously ran on Vitest's bare defaults, with no config file at
 * all. That worked, but it meant every run re-transformed every module from
 * scratch — roughly a third of wall-clock time spent redoing identical work,
 * which Vitest reported on each run ("re-done on every run").
 *
 * MERGED, not standalone: a bare vitest.config.ts would take over from
 * vite.config.ts entirely and silently drop the React plugin, the `@` alias
 * and the `__APP_VERSION__` define, changing how tests compile. Importing the
 * app config and merging keeps one source of truth for both pipelines.
 *
 * `fsModuleCache` persists transforms to node_modules/.vitest-cache (gitignored
 * via node_modules/) and is safe here: the cache key includes file content, so
 * editing a source file invalidates its own transform automatically.
 *
 * jsdom stays opt-in per file via `@vitest-environment jsdom` docblocks. Only
 * the two DOM suites need it, and making it the default would slow every other
 * suite and hide accidental DOM usage in node-environment tests.
 */
export default defineConfig(async (env) => {
  const base = typeof viteConfig === 'function' ? await viteConfig(env) : viteConfig;

  return mergeConfig(base, {
    test: {
      include: ['tests/**/*.test.{ts,tsx}'],
      // jsdom 29 makes localStorage/sessionStorage getter-only; this restores
      // writable globals so the db/backup suites can install storage shims.
      setupFiles: ['tests/setup/jsdomStorage.ts'],
      // The wall-clock budget suite (syncScale / autosaveScale /
      // syncScale100k) has been removed, so there is no second config to
      // exclude from any more: `npm test` is this one run.
      exclude: ['**/node_modules/**'],
      // Persist transforms between runs. ~30% of the suite was re-transforming
      // identical modules; this reuses them across processes.
      fsModuleCache: true,
      // Fail loudly on a stray unhandled rejection rather than letting it pass
      // silently as an unrelated later failure.
      dangerouslyIgnoreUnhandledErrors: false,
      // PBKDF2 runs at 600k iterations (the OWASP floor), so a test that
      // hashes or verifies a few passwords takes seconds under full parallel
      // load - the 5s default flaked. Still a ceiling, so a hang is caught.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  });
});
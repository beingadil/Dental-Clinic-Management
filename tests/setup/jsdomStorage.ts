/**
 * jsdom 29 exposes `window.localStorage` as a getter-only accessor. Many db and
 * backup suites swap in a storage shim with `(globalThis as any).localStorage =
 * shim`, which throws in strict mode ("Cannot set property localStorage of
 * [object Window] which has only a getter").
 *
 * Re-define the web-storage globals as writable own data properties so those
 * shims can be installed again. In the node environment there is no such
 * accessor, so this is a no-op there.
 */
for (const key of ['localStorage', 'sessionStorage'] as const) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, key);
  if (!desc || desc.writable || !desc.configurable) continue;
  let value: unknown;
  try {
    value = (globalThis as any)[key];
  } catch {
    value = undefined;
  }
  Object.defineProperty(globalThis, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  });
}

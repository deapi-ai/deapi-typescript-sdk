/**
 * Runtime detection without any static import of Node.js built-ins, so the package runs unchanged
 * on Node.js, Deno, Bun, edge workers and in browsers.
 */

type Globals = Record<string, unknown>;

const g = (): Globals => globalThis as unknown as Globals;

/** Node.js, Deno or Bun (a server-side runtime with a real process environment). */
export function isServerRuntime(globals: Globals = g()): boolean {
  if ('Deno' in globals || 'Bun' in globals) return true;
  const proc = globals.process as { versions?: { node?: unknown } } | undefined;
  return typeof proc?.versions?.node === 'string';
}

/**
 * A browser page or a web worker: an environment where an API key in the code is visible to the
 * user. Node.js / Deno / Bun (even with a DOM shim such as jsdom) and edge runtimes such as
 * Cloudflare Workers or the Vercel / Next.js edge runtime are not browser-like.
 */
export function isBrowserLike(globals: Globals = g()): boolean {
  if (isServerRuntime(globals)) return false;
  if (typeof globals.EdgeRuntime === 'string') return false; // Vercel / Next.js edge
  const nav = globals.navigator as { userAgent?: unknown } | undefined;
  if (nav?.userAgent === 'Cloudflare-Workers') return false;
  const win = globals.window as { document?: unknown } | undefined;
  if (win !== undefined && win !== null && typeof globals.document === 'object' && globals.document !== null) {
    return true;
  }
  // Web workers (dedicated / shared / service): no window, but a WorkerGlobalScope.
  if (typeof globals.importScripts === 'function') return true;
  const scope = globals.WorkerGlobalScope;
  return typeof scope === 'function' && globals.self instanceof (scope as new () => unknown);
}

/**
 * A Node.js built-in module loaded without a static import (`process.getBuiltinModule`, Node.js
 * 20.16+ / 22.3+, also Bun and Deno), so bundlers never try to resolve it. `undefined` elsewhere.
 * Pass the bare id (`'crypto'`, `'fs/promises'`).
 */
export function getBuiltinModule<T>(id: string): T | undefined {
  const proc = g().process as { getBuiltinModule?: (id: string) => unknown } | undefined;
  if (typeof proc?.getBuiltinModule !== 'function') return undefined;
  try {
    return (proc.getBuiltinModule(id) as T | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

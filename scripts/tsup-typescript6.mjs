/**
 * Preloaded by `npm run build` (node --import): lets tsup build the type declarations next to
 * TypeScript 7.
 *
 * TypeScript 7 (used by `npm run typecheck`) ships no JavaScript compiler API. tsup 9 bundles
 * the declarations with rollup-plugin-dts, which falls back to the official compatibility package
 * `@typescript/typescript6`, but tsup itself still calls `require('typescript')` to read the
 * tsconfig and fails. This hook resolves `typescript` to `@typescript/typescript6` for imports
 * from tsup only (in the main thread and in tsup's worker, which inherits the --import).
 * Remove it, and the package, once tsup falls back on its own.
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'typescript' && /[\\/]node_modules[\\/]tsup[\\/]/.test(context.parentURL ?? '')) {
      return nextResolve('@typescript/typescript6', context);
    }
    return nextResolve(specifier, context);
  },
});

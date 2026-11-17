import { defineConfig } from 'tsup';

// One universal build: no Node.js built-in is imported statically, so the same files run on
// Node.js, Deno, Bun, edge workers and in browsers (npm run check:runtime enforces it).
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  platform: 'neutral',
  splitting: false,
  treeshake: true,
});

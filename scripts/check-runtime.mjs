#!/usr/bin/env node
/**
 * Verify that the built package is universal: it must bundle for browsers and for edge workers
 * without any Node.js built-in, and must not reference Node-only globals unguarded.
 *
 *   npm run build && npm run check:runtime
 *
 * (a) esbuild bundles every entry the package `exports` for platform=browser and for a worker
 *     target (platform=neutral, conditions worker/browser); an unresolvable `node:*` / `crypto`
 *     / `fs` import fails the bundle.
 * (b) the built JavaScript is scanned for `node:` specifiers, `require("<builtin>")`, and bare
 *     `Buffer` / `process` / `__dirname` / `__filename` references (only `globalThis.process` is
 *     allowed).
 */
import { readFileSync, existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Every file the "." export can resolve to (any condition). */
function exportedFiles(entry) {
  const out = new Set();
  const walk = (node) => {
    if (typeof node === 'string') {
      if (/\.(c|m)?js$/.test(node)) out.add(node);
    } else if (node && typeof node === 'object') {
      for (const [cond, value] of Object.entries(node)) if (cond !== 'types') walk(value);
    }
  };
  walk(entry);
  return [...out];
}

const files = exportedFiles(pkg.exports['.']);
const failures = [];

if (files.length === 0) failures.push('package.json exports["."] lists no JavaScript files');
for (const file of files) {
  if (!existsSync(join(root, file))) failures.push(`${file}: missing (run npm run build first)`);
}

// (a) bundle for a browser and for a worker
const targets = [
  { name: 'browser', options: { platform: 'browser', conditions: ['browser'] } },
  { name: 'worker', options: { platform: 'neutral', conditions: ['worker', 'browser'], mainFields: ['module', 'main'] } },
];
for (const file of files) {
  for (const target of targets) {
    try {
      const result = await build({
        entryPoints: [join(root, file)],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        logLevel: 'silent',
        ...target.options,
      });
      const text = result.outputFiles.map((f) => f.text).join('\n');
      if (/["']node:/.test(text)) failures.push(`${file} [${target.name}]: bundle still references node:*`);
    } catch (err) {
      const messages = (err.errors ?? [{ text: String(err) }]).map((e) => e.text).join('; ');
      failures.push(`${file} [${target.name}]: does not bundle: ${messages}`);
    }
  }
}

// (b) scan the built code
const builtins = builtinModules.filter((m) => !m.startsWith('_')).map((m) => m.replace(/[/]/g, '\\/'));
const requireBuiltin = new RegExp(`require\\(\\s*["'](node:)?(${builtins.join('|')})["']\\s*\\)`);
const importBuiltin = new RegExp(`(from\\s*|import\\(\\s*)["'](node:)?(${builtins.join('|')})["']`);
const checks = [
  [/["'`]node:/, '`node:` specifier'],
  [requireBuiltin, 'require() of a Node.js built-in'],
  [importBuiltin, 'import of a Node.js built-in'],
  [/(^|[^.\w$])(Buffer|process|__dirname|__filename)\b(?!\s*:)/m, 'bare Node.js global (use globalThis.*)'],
];
for (const file of files) {
  const path = join(root, file);
  if (!existsSync(path)) continue;
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const code = line.replace(/`[^`]*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (m) => (/node:/.test(m) ? m : '""'));
    for (const [re, what] of checks) {
      const target = what.startsWith('bare') ? code : line;
      if (re.test(target)) failures.push(`${file}:${i + 1}: ${what}: ${line.trim().slice(0, 120)}`);
    }
  });
}

if (failures.length > 0) {
  console.error(`check:runtime failed (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`check:runtime: ${files.join(', ')} bundle for browser + worker with no Node.js built-ins`);

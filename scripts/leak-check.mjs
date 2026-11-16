#!/usr/bin/env node
// Scans files for secrets and internal data before they are committed or published.
// Usage: node scripts/leak-check.mjs            -> staged files (git diff --cached)
//        node scripts/leak-check.mjs --all      -> every tracked + untracked (non-ignored) file
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const all = process.argv.includes('--all');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const list = all
  ? git('ls-files', '--cached', '--others', '--exclude-standard')
  : git('diff', '--cached', '--name-only', '--diff-filter=ACMR');
const files = list.split('\n').map((f) => f.trim()).filter(Boolean);

const SKIP = [/^package-lock\.json$/, /^scripts\/leak-check\.mjs$/, /\.(png|jpe?g|gif|webp|mp3|mp4|wav|ico|woff2?)$/i];

const RULES = [
  // Real-looking DeAPI keys (placeholders like sk-dp-<id>-<secret> are allowed)
  { name: 'deapi api key', re: /sk-dp-(?!<)[A-Za-z0-9]{4,}-[A-Za-z0-9]{8,}/ },
  { name: 'legacy deapi key', re: /\b\d{1,10}\|[A-Za-z0-9]{30,}\b/ },
  { name: 'bearer token', re: /Bearer\s+(?!\$\{|<|sk-dp-<)[A-Za-z0-9._\-|]{20,}/ },
  { name: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'aws key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'github token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: 'slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'generic secret assignment', re: /(api[_-]?key|secret|password|token)\s*[:=]\s*['"][A-Za-z0-9+/_\-]{24,}['"]/i },
  // Local machine / internal data
  { name: 'absolute windows user path', re: /[A-Za-z]:[\/](Users|W)[\/]/ },
  { name: 'absolute unix home path', re: /\/(home|Users)\/[a-z][a-z0-9_-]+\//i },
  { name: 'internal ticket id', re: /\bDEV-\d{2,}\b/ },
  { name: 'non-production deapi host', re: /\b[a-z0-9-]+\.(?:dev|stage|staging|test|internal|local)\.deapi\.ai\b|\b(?:dev|stage|staging)[a-z0-9-]*\.deapi\.ai\b/i },
  { name: 'private ip', re: /\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/ },
  { name: 'email address', re: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org)|anthropic\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];

const ALLOWED_FILES_WITH_ENV = /^\.env\.example$/;
let problems = 0;
for (const file of files) {
  if (SKIP.some((re) => re.test(file)) || !existsSync(file)) continue;
  if (/(^|\/)\.env(\.|$)/.test(file) && !ALLOWED_FILES_WITH_ENV.test(file)) {
    console.error(`LEAK  ${file}: .env file must never be committed`);
    problems++;
    continue;
  }
  const text = all ? readFileSync(file, 'utf8') : git('show', `:${file}`);
  text.split('\n').forEach((line, i) => {
    if (line.includes('leak-check: allow')) return;
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        console.error(`LEAK  ${file}:${i + 1}  [${rule.name}]  ${line.trim().slice(0, 160)}`);
        problems++;
      }
    }
  });
}
if (problems) {
  console.error(`\nleak-check: ${problems} possible leak(s). Fix them, or mark a false positive with "leak-check: allow".`);
  process.exit(1);
}
console.log(`leak-check: ${files.length} file(s) clean`);

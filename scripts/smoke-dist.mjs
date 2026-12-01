#!/usr/bin/env node
/**
 * Smoke-test the built package on the Node.js version that runs this script, with no dev
 * dependencies: the development tools need a newer Node.js than the published package, so CI
 * builds on a current Node.js and then runs this on the oldest supported one.
 *
 *   npm run build && node scripts/smoke-dist.mjs
 *
 * Loads the ESM and the CJS build, makes a request through an injected `fetch`, and exercises
 * the Node-only helpers that load built-ins at run time (`fileFromPath()`, `verifySignature()`).
 * No network access.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const esm = await import(pathToFileURL(join(root, 'dist', 'index.js')).href);
const cjs = createRequire(import.meta.url)(join(root, 'dist', 'index.cjs'));

const dir = mkdtempSync(join(tmpdir(), 'deapi-smoke-'));
try {
  for (const [name, sdk] of [['esm', esm], ['cjs', cjs]]) {
    const urls = [];
    const fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ data: { balance: 1.5 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = new sdk.DeapiClient({ apiKey: 'test-key-123', baseUrl: 'https://api.example.test', fetch });
    const balance = await client.balance();
    if (balance.balance !== 1.5 || !urls[0]?.endsWith('/account/balance')) {
      throw new Error(`${name}: unexpected balance() result ${JSON.stringify(balance)} from ${urls[0]}`);
    }

    const path = join(dir, `${name}.txt`);
    writeFileSync(path, 'hello');
    const file = await sdk.fileFromPath(path);
    if (file.data.byteLength !== 5 || file.filename !== `${name}.txt`) {
      throw new Error(`${name}: fileFromPath() returned ${file.data.byteLength} bytes as ${file.filename}`);
    }

    const payload = '{"event":"job.completed"}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac('sha256', 'whsec').update(`${timestamp}.${payload}`).digest('hex')}`;
    sdk.verifySignature({ payload, signature, timestamp, secret: 'whsec' });
    await sdk.verifySignatureAsync({ payload, signature, timestamp, secret: 'whsec' });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`smoke-dist: ESM + CJS builds work on Node.js ${process.version}`);

/**
 * Concurrent batch processing.
 *
 * Every SDK method returns a promise, so submitting and waiting for many jobs at once is plain
 * Promise.all (or Promise.allSettled when one failure must not reject the whole batch).
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/async_batch.ts
 */
import { DeapiClient, InsufficientPermissionsError } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });

// Check the balance before submitting (needs an ADMIN key; API-role keys get a 403).
try {
  const balance = await client.balance();
  console.log(`Account balance: $${balance.balance}`);
} catch (err) {
  if (!(err instanceof InsufficientPermissionsError)) throw err;
  console.log('Balance needs an ADMIN key; continuing.');
}

const prompts = [
  'a mountain landscape at golden hour',
  'an ocean sunset with dramatic clouds',
  'a misty forest path in autumn',
  'a futuristic city skyline at night',
];

console.log(`\nSubmitting ${prompts.length} jobs concurrently...`);
const jobs = await Promise.all(
  prompts.map((prompt, i) =>
    client.images.generate({ prompt, model: 'Flux1schnell', width: 1024, height: 1024, seed: i + 1 }),
  ),
);
for (const job of jobs) console.log(`  Submitted: ${job.requestId}`);

console.log('\nWaiting for results...');
const results = await Promise.allSettled(jobs.map((job) => job.wait()));

results.forEach((outcome, i) => {
  console.log(`\n  Job ${i + 1}: ${prompts[i]}`);
  if (outcome.status === 'rejected') {
    console.log(`    Failed to wait: ${String(outcome.reason)}`);
    return;
  }
  console.log(`    Status: ${outcome.value.status}`);
  console.log(`    URL: ${outcome.value.result_url}`);
});

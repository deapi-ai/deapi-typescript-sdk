/**
 * Error handling examples.
 *
 * Shows how to tell the SDK's error classes apart, how to check the price against the balance
 * before submitting, and how to poll a job manually.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/error_handling.ts
 */
import { setTimeout as sleep } from 'node:timers/promises';

import {
  AccountSuspendedError,
  AuthenticationError,
  DeapiClient,
  DeapiError,
  InsufficientBalanceError,
  InsufficientPermissionsError,
  IpNotAllowedError,
  JobStatus,
  JobTimeoutError,
  KeyLimitExceededError,
  NetworkError,
  PayloadTooLargeError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ValidationError,
} from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });

// --- Example 1: catching specific errors ---
// instanceof checks run top to bottom, so subclasses come before their parents
// (KeyLimitExceededError before PaymentRequiredError, InsufficientBalanceError before ValidationError).

async function generateWithErrorHandling(): Promise<void> {
  try {
    const job = await client.images.generate({
      prompt: 'a beautiful landscape',
      model: 'Flux1schnell',
      width: 1024,
      height: 1024,
      seed: 42,
    });
    const result = await job.wait({ maxWait: 120_000 });
    if (result.status === JobStatus.ERROR) {
      // A failed job resolves (it is not thrown): inspect the failure fields.
      console.log(`Job failed: ${result.error_code} / ${result.error_reason}, retryable=${result.retryable}`);
      return;
    }
    console.log(`Success: ${result.result_url}`);
  } catch (err) {
    if (err instanceof AuthenticationError) {
      // err.code is one of: missing_key, invalid_key, key_expired, key_revoked
      console.log(`Authentication failed (${err.code}). Check your DEAPI_API_KEY.`);
    } else if (err instanceof KeyLimitExceededError) {
      // 402: the API KEY's spend limit is used up (not the account balance).
      console.log(`Key spend limit reached: used ${err.used} of ${err.limit}. Resets at: ${err.resetsAt ?? 'never'}`);
    } else if (err instanceof IpNotAllowedError) {
      console.log("This IP address is not in the API key's allowlist.");
    } else if (err instanceof InsufficientPermissionsError) {
      console.log("This API key's role cannot call this endpoint (admin-only).");
    } else if (err instanceof AccountSuspendedError) {
      // Only a 403 without an error code means the account itself is suspended.
      console.log('Account suspended. Contact support.');
    } else if (err instanceof PermissionDeniedError) {
      // Any other 403: inspect err.code
      console.log(`Forbidden (${err.code}): ${err.message}`);
    } else if (err instanceof InsufficientBalanceError) {
      // 422: the ACCOUNT is out of credit (different from the key spend limit above).
      console.log('Not enough credits. Top up at https://deapi.ai');
    } else if (err instanceof PayloadTooLargeError) {
      console.log('Uploaded file is too large.');
    } else if (err instanceof ValidationError) {
      // err.errors maps field -> messages
      console.log(`Invalid request: ${err.message}`);
      for (const [field, messages] of Object.entries(err.errors)) {
        console.log(`  ${field}: ${messages.join(', ')}`);
      }
    } else if (err instanceof RateLimitError) {
      // The SDK retries 429s itself; this is thrown once maxRetries is used up.
      console.log(`Rate limited (${err.limitType}). Retry after ${err.retryAfter}s`);
    } else if (err instanceof JobTimeoutError) {
      // The job keeps running on the server: resume with client.jobs.get(requestId).wait().
      console.log(`Job ${err.requestId} is still running. Resume it later or increase maxWait.`);
    } else if (err instanceof NetworkError) {
      // On a job-creating POST, check whether the job exists before resubmitting
      // (unless err.neverSent is true: then the request provably never reached the server).
      console.log(`Network error (neverSent=${err.neverSent}). Check your connection.`);
    } else if (err instanceof ServerError) {
      console.log('Server error. Try again later.');
    } else if (err instanceof DeapiError) {
      // Catch-all for any other API error
      console.log(`API error ${err.statusCode} ${err.code}: ${err.message}`);
    } else {
      throw err;
    }
  }
}

// --- Example 2: check the price against the balance before generating ---

async function checkThenGenerate(): Promise<void> {
  const params = { prompt: 'a cat in space', model: 'Flux1schnell', width: 1024, height: 1024, seed: 42 };

  let balance: number;
  try {
    balance = (await client.balance()).balance; // ADMIN key only
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      console.log('Reading the balance needs an ADMIN key; skipping this example.');
      return;
    }
    throw err;
  }
  console.log(`Current balance: $${balance}`);

  const price = await client.images.generatePrice(params);
  console.log(`Job cost: $${price.price}`);

  if (price.price != null && balance < price.price) {
    console.log('Not enough credits!');
    return;
  }

  const result = await (await client.images.generate(params)).wait();
  console.log(`Generated: ${result.result_url}`);
}

// --- Example 3: manual polling with progress ---

async function manualPolling(): Promise<void> {
  const job = await client.images.generate({
    prompt: 'a detailed cityscape',
    model: 'Flux1schnell',
    width: 1024,
    height: 1024,
    seed: 42,
  });

  for (;;) {
    const result = await job.status();
    console.log(`  Status: ${result.status} | Progress: ${result.progress}%`);

    if (result.status === JobStatus.DONE) {
      console.log(`  Result: ${result.result_url}`);
      break;
    }
    if (result.status === JobStatus.ERROR) {
      console.log(`  Job failed: ${result.error_code} / ${result.error_reason}`);
      break;
    }
    await sleep(2_000);
  }
  // job.wait({ onStatus: (r) => console.log(r.progress) }) does the same with backoff.
}

console.log('=== Error handling ===');
await generateWithErrorHandling();

console.log('\n=== Check then generate ===');
await checkThenGenerate();

console.log('\n=== Manual polling ===');
await manualPolling();

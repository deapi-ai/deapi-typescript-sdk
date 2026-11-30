/**
 * Webhook receiver with signature verification, using only node:http.
 *
 * Submit jobs with { webhook_url: 'https://example.com/webhooks/deapi', webhook_secret: SECRET }
 * (the URL must be public https; use a tunnel during development) and run this server behind it.
 *
 * Usage:
 *   export DEAPI_WEBHOOK_SECRET="<the 32-255 character secret you pass as webhook_secret>"
 *   npx tsx examples/webhook_server.ts
 *
 * Express and Next.js versions are in the README ("Webhooks").
 */
import { createServer, type IncomingMessage } from 'node:http';

import { constructEvent, InvalidSignatureError } from '../src/index.js';

const WEBHOOK_SECRET = process.env.DEAPI_WEBHOOK_SECRET ?? '';
const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY_BYTES = 1024 * 1024;

// Deliveries can be retried or replayed within the tolerance window: process each one once.
// Use a shared store with a TTL (Redis, a database table, ...) when running more than one instance.
const seenDeliveries = new Map<string, number>();
function firstDelivery(id: string): boolean {
  const now = Date.now();
  for (const [key, at] of seenDeliveries) if (now - at > 3_600_000) seenDeliveries.delete(key);
  if (seenDeliveries.has(id)) return false;
  seenDeliveries.set(id, now);
  return true;
}

/** Read the raw body: the signature covers the exact bytes, so never re-serialise parsed JSON. */
async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('payload too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

const server = createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method !== 'POST' || req.url !== '/webhooks/deapi') return reply(404, { error: 'Not found' });

  let payload: Buffer;
  try {
    payload = await readRawBody(req);
  } catch {
    return reply(413, { error: 'Payload too large' });
  }

  // Node lower-cases incoming header names.
  console.log(
    `Received webhook: event=${header(req, 'x-deapi-event')}, delivery=${header(req, 'x-deapi-delivery-id')}`,
  );

  let event;
  try {
    event = constructEvent({
      payload,
      signature: header(req, 'x-deapi-signature'),
      timestamp: header(req, 'x-deapi-timestamp'),
      secret: WEBHOOK_SECRET,
    });
  } catch (err) {
    if (err instanceof InvalidSignatureError) {
      console.log(`Invalid signature: ${err.message}`);
      return reply(403, { error: 'Invalid signature' });
    }
    console.error(err);
    return reply(400, { error: 'Bad request' });
  }

  if (!firstDelivery(event.delivery_id)) return reply(200, { ok: true, duplicate: true });

  const data = event.data;
  switch (event.event) {
    case 'job.completed':
      console.log(`Job ${data.job_request_id} completed!`);
      console.log(`  Type: ${data.job_type}`);
      console.log(`  Result: ${data.result_url}`);
      console.log(`  Processing time: ${data.processing_time_ms}ms`);
      break;
    case 'job.processing':
      console.log(`Job ${data.job_request_id} started processing`);
      break;
    case 'job.failed':
      console.log(`Job ${data.job_request_id} failed: ${data.error_code} / ${data.error_reason}`);
      // Final: a refundable job is refunded before job.failed is sent.
      console.log(`  Retryable: ${data.retryable}, refunded: ${data.refunded}, charged: ${data.price?.amount}`);
      break;
    default:
      console.log(`Unhandled event type ${event.event}`);
  }

  // Answer quickly; do slow work (downloads, database writes) after responding or in a queue.
  return reply(200, { ok: true });
});

if (!WEBHOOK_SECRET) {
  console.warn('WARNING: DEAPI_WEBHOOK_SECRET is not set. Signature verification will fail.');
}
server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}/webhooks/deapi`));

/**
 * Real-time job status over WebSocket.
 *
 * Opens one WebSocket connection, submits an image generation and follows its progress live.
 * With --watch it just prints every status event on your channel (all of your jobs).
 *
 * Uses the global WebSocket (Node.js 22+). On Node.js 20 install `ws` and pass it:
 *   client.realtime({ WebSocket })   // import WebSocket from 'ws'
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   # the "Client ID" shown in your deAPI dashboard (discovered from the API where it can be)
 *   # export DEAPI_CLIENT_ID="your-client-id"
 *   npx tsx examples/realtime_status.ts
 *   npx tsx examples/realtime_status.ts --watch
 */
import { DeapiClient, type JobStatusEvent } from '../src/index.js';

function printProgress(event: JobStatusEvent): void {
  const progress = event.progress != null ? `${event.progress.toFixed(0)}%` : '...';
  console.log(`  ${event.status}: ${progress}`);
}

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
// clientId falls back to DEAPI_CLIENT_ID, then to GET /websocket (asked once at connect time).
// Where that endpoint is not available, set DEAPI_CLIENT_ID (the Client ID from your dashboard);
// the production WebSocket server is built in. Servers acting for many users pass it explicitly.
const rt = client.realtime();

try {
  // Open the connection BEFORE submitting jobs so no event is missed.
  await rt.connect();

  if (process.argv.includes('--watch')) {
    console.log('Watching job events (Ctrl+C to stop)...');
    process.once('SIGINT', () => void rt.close());
    for await (const event of rt.events()) {
      console.log(`${event.request_id}: ${event.status} ${event.progress ?? ''}`);
    }
  } else {
    console.log('Generating image...');
    const job = await client.images.generate({
      prompt: 'a cat floating in a nebula, photorealistic',
      negative_prompt: 'blurry, low quality, distorted',
      model: 'Flux1schnell',
      width: 1024,
      height: 1024,
      seed: 42,
    });
    console.log(`Job submitted: ${job.requestId}`);

    const result = await rt.wait(job, { onProgress: printProgress });
    console.log(`Status: ${result.status}`);
    console.log(`Image URL: ${result.result_url}`);
  }
} finally {
  await client.close(); // closes every realtime session opened by this client
}

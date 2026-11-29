/**
 * Chat (LLMs) through deAPI's OpenAI-compatible API, with the same API key.
 *
 * Lists the chat models with their per-token prices, then asks one short question twice: once as
 * a complete response and once streamed. Both print the USD cost (`usage.cost`). The requests are
 * kept small (short prompt, small max_tokens, reasoning off), but they are billed.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/chat.ts                 # MODEL=seed-2.0-mini by default
 */
import { DeapiClient } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
const model = process.env.MODEL ?? 'seed-2.0-mini';

console.log('Chat models (USD per 1M tokens, input / output):');
for (const m of await client.chat.models()) {
  const perMillion = (v: string): string => (Number(v) * 1e6).toFixed(3);
  console.log(`  ${m.id.padEnd(30)} ${perMillion(m.pricing.prompt)} / ${perMillion(m.pricing.completion)}`);
}

const messages = [{ role: 'user' as const, content: 'Name one primary colour. One word.' }];

// --- Complete response ---
const { data, cost } = await client.chat.completions.createWithResponse({
  model,
  messages,
  max_tokens: 16,
  reasoning_effort: 'none',
});
console.log(`\n${model}: ${data.choices[0]?.message.content}`);
console.log(`usage.cost $${data.usage?.cost} (X-DeAPI-Cost header: $${cost})`);

// --- Streamed response ---
const stream = await client.chat.completions.create({
  model,
  messages,
  max_tokens: 16,
  reasoning_effort: 'none',
  stream: true,
});
process.stdout.write('\nStreamed: ');
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
  if (chunk.usage) console.log(`\nusage.cost $${chunk.usage.cost}`); // last chunk
}

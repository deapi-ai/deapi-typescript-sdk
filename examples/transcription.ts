/**
 * Transcription examples: the unified endpoint and both transcript formats.
 *
 * Models whose card has info.limits.output_format === "json" (e.g. WhisperLargeV3Ct2) always
 * return a JSON document (text, language, segments with start/end/speaker/words). Models with
 * output_format === null (e.g. WhisperLargeV3) return plain text with timestamps written inline.
 * getTranscript() handles both and returns a Transcript.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/transcription.ts
 *   npx tsx examples/transcription.ts interview.mp3     # also transcribe a local file
 */
import { DeapiClient, fileFromPath } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
const SOURCE_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

async function show(
  model: string,
  options: { ts_level?: string; diarize?: boolean; lang?: string } = {},
): Promise<void> {
  const job = await client.transcription.create({
    source_url: SOURCE_URL,
    model,
    include_ts: true,
    ...options,
  });
  const result = await job.wait();
  // Uses the inline result if present, otherwise downloads result_url
  // (without sending your API key to the storage host).
  const transcript = await client.transcription.getTranscript(result);
  console.log(`${model}: format=${transcript.format}`);
  console.log(transcript.text.slice(0, 300));
  for (const seg of transcript.segments.slice(0, 3)) {
    // segments is empty for format === "text"
    console.log(`  [${seg.start} - ${seg.end}] ${seg.speaker ?? ''} ${seg.text}`);
  }
}

console.log('JSON-format model (segments, optional diarization):');
await show('WhisperLargeV3Ct2', { ts_level: 'segment', diarize: true, lang: 'en' });

console.log('\nPlain-text model (timestamps inline in the text):');
await show('WhisperLargeV3');

// --- File upload (pass an audio/video path as the first argument) ---

const filePath = process.argv[2];
if (filePath) {
  console.log('\nTranscribing local file...');
  const job = await client.transcription.create({
    source_file: await fileFromPath(filePath), // a bare string is never accepted as a file
    include_ts: false,
    model: 'WhisperLargeV3',
    return_result_in_response: true,
  });
  const result = await job.wait();
  console.log(`Transcription: ${result.result}`);
}

// --- Price calculation ---

console.log('\nCalculating transcription price...');
let price = await client.transcription.createPrice({
  source_url: SOURCE_URL,
  include_ts: true,
  model: 'WhisperLargeV3',
});
console.log(`Cost: $${price.price}`);

// Or estimate by duration (no source needed):
price = await client.transcription.createPrice({
  include_ts: true,
  model: 'WhisperLargeV3',
  duration_seconds: 120,
});
console.log(`Cost for 2 min audio: $${price.price}`);

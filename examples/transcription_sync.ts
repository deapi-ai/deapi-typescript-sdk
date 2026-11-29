/**
 * Fast transcription of SHORT audio only: up to 60 seconds and 16 MiB per file. For voice notes,
 * commands and short clips; for anything longer use the regular transcription,
 * client.transcription.create() (examples/transcription.ts). The transcript comes back in the HTTP
 * response (no job, no polling).
 *
 * Synchronous transcription is in limited availability; accounts without access get a 404 or a
 * 422 on `model`. This example then falls back to the async endpoint.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/transcription_sync.ts voice-note.webm
 */
import { DeapiClient, ValidationError, fileFromPath, isSyncTranscriptionUnavailable } from '../src/index.js';

const filePath = process.argv[2];
if (!filePath) {
  console.error('Usage: npx tsx examples/transcription_sync.ts <audio file, up to 60 s>');
  process.exit(1);
}

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
const audio = await fileFromPath(filePath); // a bare string is never accepted as a file

try {
  // Free price quote (billed per second of audio).
  const price = await client.transcription.transcribeSyncPrice({ source_file: audio });
  console.log(`Quote: $${price.price}`);

  const result = await client.transcription.transcribeSync({
    source_file: audio,
    ts_level: 'word', // 'segment' (default) or 'word'; implies include_ts
  });
  console.log(`[${result.language}] ${result.transcription}`);
  console.log(`${result.duration} s of audio, charged $${result.price}`);
  for (const seg of result.segments ?? []) {
    console.log(`  [${seg.start} - ${seg.end}] ${seg.text}`);
    for (const w of seg.words ?? []) console.log(`    ${w.start}-${w.end} ${w.word}`);
  }
} catch (err) {
  if (isSyncTranscriptionUnavailable(err)) {
    console.log('Fast transcription is not available for this account; using the regular transcription.');
    const job = await client.transcription.create({
      source_file: audio,
      model: 'WhisperLargeV3Ct2',
      return_result_in_response: true,
    });
    const transcript = await client.transcription.getTranscript(await job.wait());
    console.log(transcript.text);
  } else if (err instanceof ValidationError && err.errors.source_file) {
    // e.g. longer than 60 s, unreadable or unsupported file; the message points to create()
    console.error(`File rejected: ${err.message}`);
  } else {
    throw err;
  }
}

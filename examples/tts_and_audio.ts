/**
 * Text-to-speech and music generation examples.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/tts_and_audio.ts
 *   npx tsx examples/tts_and_audio.ts voice_sample.wav   # also clone a voice (5-15 s clip)
 *   COMPOSE=1 npx tsx examples/tts_and_audio.ts          # also compose a 30 s track
 */
import { DeapiClient, fileFromPath } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });

// --- Text-to-speech ---

console.log('Generating speech...');
const speech = await (
  await client.audio.synthesize({
    text: 'Hello! Welcome to deAPI, the distributed AI inference platform.',
    model: 'Kokoro',
    voice: 'af_sky',
    lang: 'en-us',
    format: 'mp3',
    speed: 1.0,
    sample_rate: 24000,
  })
).wait();
console.log(`Audio URL: ${speech.result_url}`);

// --- TTS with voice cloning (pass a reference clip as the first argument) ---
// Needs a model whose card has supports_voice_clone (Kokoro does not clone).

const refPath = process.argv[2];
if (refPath) {
  console.log('\nCloning voice...');
  const cloned = await (
    await client.audio.synthesize({
      text: 'This is generated using a cloned voice.',
      model: 'Qwen3_TTS_12Hz_1_7B_Base',
      lang: 'English',
      format: 'mp3',
      mode: 'voice_clone',
      ref_audio: await fileFromPath(refPath), // 5-15 second reference clip
      ref_text: 'The original text spoken in the reference.',
    })
  ).wait();
  console.log(`Cloned voice audio: ${cloned.result_url}`);
}

// --- TTS price calculation ---

let price = await client.audio.synthesizePrice({
  model: 'Kokoro',
  lang: 'en-us',
  format: 'mp3',
  speed: 1.0,
  sample_rate: 24000,
  text: 'Hello! Welcome to deAPI.',
});
console.log(`\nTTS price: $${price.price}`);

// Or estimate by character count:
price = await client.audio.synthesizePrice({
  model: 'Kokoro',
  lang: 'en-us',
  format: 'mp3',
  speed: 1.0,
  sample_rate: 24000,
  count_text: 500, // 500 characters
});
console.log(`Price for 500 chars: $${price.price}`);

// --- Music generation (set COMPOSE=1) ---

if (process.env.COMPOSE === '1') {
  console.log('\nComposing music...');
  const music = await (
    await client.audio.compose({
      caption: 'upbeat electronic track with synth leads and a driving bassline',
      model: 'AceStep_1_5_XL_Turbo_INT8',
      duration: 30, // seconds of music (10-300)
      inference_steps: 8, // fixed for this model
      guidance_scale: 1.0, // fixed for this model
      seed: 42,
      format: 'mp3',
      lyrics: 'Dancing in the moonlight, feeling so alive',
      bpm: 128,
    })
  ).wait();
  console.log(`Music URL: ${music.result_url}`);
}

/**
 * Video generation examples: text-to-video, image-to-video, audio-to-video and upscale.
 *
 * Text-to-video and the price quote always run. The other operations run when you provide input
 * files through environment variables.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/video_generation.ts
 *   FIRST_FRAME=landscape.jpg npx tsx examples/video_generation.ts                    # + image-to-video
 *   FIRST_FRAME=day.jpg LAST_FRAME=night.jpg npx tsx examples/video_generation.ts     # + keyframe transition
 *   AUDIO=track.mp3 npx tsx examples/video_generation.ts                              # + audio-to-video
 *   VIDEO=low_res.mp4 npx tsx examples/video_generation.ts                            # + upscale
 */
import { DeapiClient, fileFromPath } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
const { FIRST_FRAME, LAST_FRAME, AUDIO, VIDEO } = process.env;

// --- Price calculation ---

const price = await client.video.generatePrice({
  prompt: 'a rocket launching',
  model: 'Ltx2_5_22B_Dist_INT8',
  width: 768,
  height: 512,
  seed: 42,
  frames: 120,
  fps: 24,
});
console.log(`Video generation price: $${price.price}`);

// --- Text-to-video ---

console.log('\nGenerating video from text...');
const job = await client.video.generate({
  prompt: 'a rocket launching into space, cinematic, slow motion',
  model: 'Ltx2_5_22B_Dist_INT8',
  width: 768,
  height: 512,
  seed: 42,
  frames: 120,
  fps: 24,
});
console.log(`Job submitted: ${job.requestId}`);

// Video jobs take a while: allow up to 10 minutes and show progress.
const result = await job.wait({ maxWait: 600_000, onStatus: (r) => console.log(`  ${r.status} ${r.progress ?? 0}%`) });
console.log(`Status: ${result.status}`);
console.log(`Video URL: ${result.result_url}`);

// --- Image-to-video (animate a still image, optionally towards a last frame) ---

if (FIRST_FRAME) {
  console.log('\nAnimating image...');
  const animated = await (
    await client.video.animate({
      prompt: LAST_FRAME
        ? 'smooth transition from day to night'
        : 'gentle camera pan across the landscape with clouds moving',
      first_frame_image: await fileFromPath(FIRST_FRAME),
      last_frame_image: LAST_FRAME ? await fileFromPath(LAST_FRAME) : undefined,
      model: 'Ltx2_5_22B_Dist_INT8',
      seed: 42,
      width: 768,
      height: 512,
      frames: 120,
      fps: 24,
    })
  ).wait({ maxWait: 600_000 });
  console.log(`Animated video: ${animated.result_url}`);
}

// --- Audio-to-video ---

if (AUDIO) {
  console.log('\nGenerating video from audio...');
  const synced = await (
    await client.video.generateFromAudio({
      prompt: 'abstract shapes pulsing to the beat',
      audio: await fileFromPath(AUDIO),
      model: 'Ltx2_5_22B_Dist_INT8',
      width: 512,
      height: 512,
      seed: 42,
      frames: 97,
      fps: 24,
      // Optional keyframes for more control:
      // first_frame_image: await fileFromPath('start_frame.png'),
      // last_frame_image: await fileFromPath('end_frame.png'),
    })
  ).wait({ maxWait: 600_000 });
  console.log(`Audio-to-video: ${synced.result_url}`);
}

// --- Video upscale ---

if (VIDEO) {
  console.log('\nUpscaling video...');
  const upscaled = await (
    await client.video.upscale({ video: await fileFromPath(VIDEO), model: 'FlashVSR_Tiny', scale: 2 })
  ).wait({ maxWait: 600_000 });
  console.log(`Upscaled: ${upscaled.result_url}`);
}

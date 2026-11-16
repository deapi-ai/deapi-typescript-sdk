/**
 * Basic image generation examples.
 *
 * Text-to-image always runs. Image-to-image, upscale and background removal run when you pass an
 * image file as the first argument.
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/basic_image.ts
 *   npx tsx examples/basic_image.ts photo.jpg
 */
import { DeapiClient, fileFromPath } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });

// --- Check the price before generating ---

const price = await client.images.generatePrice({
  prompt: 'a cat floating in a nebula, photorealistic',
  model: 'Flux1schnell',
  width: 1024,
  height: 1024,
  seed: 42,
});
console.log(`Generation will cost: $${price.price}`);

// --- Text-to-image ---

console.log('\nGenerating image...');
const job = await client.images.generate({
  prompt: 'a cat floating in a nebula, photorealistic',
  negative_prompt: 'blurry, low quality, distorted',
  model: 'Flux1schnell',
  width: 1024,
  height: 1024,
  seed: 42,
});
console.log(`Job submitted: ${job.requestId}`);

const result = await job.wait();
console.log(`Status: ${result.status}`);
console.log(`Image URL: ${result.result_url}`);
if (result.results_alt_formats) {
  console.log('Alt formats:', result.results_alt_formats);
}

// --- Operations on an existing image (pass a path as the first argument) ---

const imagePath = process.argv[2];
if (imagePath) {
  // A bare string is never accepted as a file: read it explicitly.
  const image = await fileFromPath(imagePath);

  console.log('\nTransforming image...');
  const transformed = await (
    await client.images.transform({
      prompt: 'make it look like a watercolor painting',
      image,
      model: 'QwenImageEdit_Plus_NF4',
      steps: 30,
      seed: 42,
    })
  ).wait();
  console.log(`Transformed: ${transformed.result_url}`);

  console.log('\nUpscaling image...');
  const upscaled = await (await client.images.upscale({ image, model: 'RealESRGAN_x4' })).wait();
  console.log(`Upscaled: ${upscaled.result_url}`);

  console.log('\nRemoving background...');
  const cutout = await (await client.images.removeBackground({ image, model: 'Ben2' })).wait();
  console.log(`Background removed: ${cutout.result_url}`);
} else {
  console.log('\nPass an image path to also try transform, upscale and background removal.');
}

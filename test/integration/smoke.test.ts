/**
 * Smoke test against the live API. Runs only with `npm run test:integration` and only when
 * DEAPI_API_KEY is set. It makes FREE calls only (catalogue reads, a price quote, a job status
 * lookup); it never submits a job.
 */
import { describe, expect, it } from 'vitest';
import { DeapiClient, DeapiError, InferenceType } from '../../src/index.js';

const hasKey = Boolean(process.env.DEAPI_API_KEY?.trim());

describe.skipIf(!hasKey)('live API smoke test (free calls only)', () => {
  const client = (): DeapiClient => new DeapiClient(); // reads DEAPI_API_KEY / DEAPI_BASE_URL

  it('models.list returns a page', async () => {
    const page = await client().models.list({ limit: 5 });
    expect(Array.isArray(page.data)).toBe(true);
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.data.length).toBeLessThanOrEqual(5);
    for (const m of page.data) expect(typeof m.slug).toBe('string');
  });

  it('models.get finds the first listed slug', async () => {
    const c = client();
    const [first] = (await c.models.list({ limit: 5 })).data;
    expect(first).toBeDefined();
    const found = await c.models.get(first!.slug);
    expect(found?.slug).toBe(first!.slug);
  });

  it('images.generatePrice quotes a text-to-image model (no job is submitted)', async (ctx) => {
    const c = client();
    const models = await c.models.listAll({ inference_types: [InferenceType.TXT2IMG] });
    const model = models.find((m) => m.inference_types.includes(InferenceType.TXT2IMG));
    if (!model) {
      ctx.skip();
      return;
    }
    const quote = await c.images.generatePrice({ prompt: 'a lighthouse at dusk', model: model.slug });
    expect(quote.price === undefined || quote.price === null || typeof quote.price === 'number').toBe(true);
  });

  it('jobs.status of an unknown request id fails with a DeapiError', async () => {
    const err = await client()
      .jobs.status('00000000-0000-0000-0000-000000000000')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeapiError);
  });
});

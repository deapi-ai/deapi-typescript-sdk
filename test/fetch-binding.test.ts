import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeapiClient } from '../src/index.js';

// Browsers throw "Illegal invocation" when window.fetch is called with a `this` other than
// the window (or undefined). Node's fetch does not care, so emulate the browser check.
function browserLikeFetch(): typeof fetch {
  return function strictFetch(this: unknown): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      return Promise.reject(new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation"));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ data: { balance: 1.5 } }), { headers: { 'Content-Type': 'application/json' } }),
    );
  } as typeof fetch;
}

describe('fetch binding', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the global fetch without a foreign `this` (browser "Illegal invocation")', async () => {
    vi.stubGlobal('fetch', browserLikeFetch());
    const client = new DeapiClient({ apiKey: 'test-key-123', baseUrl: 'https://api.example.test', maxRetries: 0 });
    await expect(client.balance()).resolves.toMatchObject({ balance: 1.5 });
  });

  it('calls an injected fetch without a foreign `this`', async () => {
    const client = new DeapiClient({
      apiKey: 'test-key-123',
      baseUrl: 'https://api.example.test',
      maxRetries: 0,
      fetch: browserLikeFetch(),
    });
    await expect(client.balance()).resolves.toMatchObject({ balance: 1.5 });
  });

  it('downloads use the same unbound call', async () => {
    vi.stubGlobal('fetch', browserLikeFetch());
    const client = new DeapiClient({ apiKey: 'test-key-123', baseUrl: 'https://api.example.test', maxRetries: 0 });
    await expect(client.downloadText('https://example.com/result.json')).resolves.toContain('balance');
  });
});

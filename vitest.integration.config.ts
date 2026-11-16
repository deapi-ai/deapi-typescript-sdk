import { defineConfig } from 'vitest/config';

// Integration tests call the production API and cost money. They run only with
// `npm run test:integration` and need DEAPI_API_KEY in the environment.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    testTimeout: 600_000,
  },
});

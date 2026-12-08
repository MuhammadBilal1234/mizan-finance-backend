import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Remote Postgres (TEST_LIVE_DB) adds network latency to every query.
    testTimeout: process.env.TEST_LIVE_DB === 'true' ? 120_000 : 30_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: 'test', ALLOW_DEV_AUTH: 'true' },
  },
});

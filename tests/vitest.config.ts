import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // These tests start a real HTTP server and exchange real requests, so they
    // are slower than the unit suites. A generous timeout avoids flakiness on a
    // loaded machine without hiding a genuine hang.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

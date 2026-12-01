import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // The sync client is deliberately free of DOM dependencies, so it can be
    // tested in a plain Node environment. Only `localStorage` is referenced, and
    // the tests inject an in-memory store instead.
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});

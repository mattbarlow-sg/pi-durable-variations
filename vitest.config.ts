import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.mjs'],
    globalSetup: ['tests/fixtures/build-once.ts'],
    reporters: ['default'],
    testTimeout: 10_000,
  },
});

import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest configuration for the README screenshots.
 *
 * The configuration is in a separate file, so npm test does not change the images in the documentation.
 */
export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    name: 'screenshots',
    environment: 'node',
    include: ['e2e/readme.shots.ts'],
    globalSetup: ['e2e/build.setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    expect: { poll: { timeout: 15_000, interval: 50 } },
  },
});

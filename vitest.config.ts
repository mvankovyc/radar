import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Tests must never touch the network; see tests/setup.ts.
    setupFiles: ['tests/setup.ts'],
  },
});

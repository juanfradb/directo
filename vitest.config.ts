import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@directo/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@directo/relay': path.resolve(__dirname, 'packages/relay/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/src/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});

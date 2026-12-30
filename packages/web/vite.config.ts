import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@directo/core': path.resolve(__dirname, '../core/src/index.ts'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 4173,
  },
});

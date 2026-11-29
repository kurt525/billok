import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: { include: ['scripts/qa-upstream-flow.test.ts'], environment: 'node', testTimeout: 120000 },
  resolve: { alias: { '@': path.resolve(__dirname, '../src') } },
});

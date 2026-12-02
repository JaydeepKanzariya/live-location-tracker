import { defineConfig } from 'vitest/config';

// Needs the compose stack running (npm run v1:infra:up) + migrations applied (npm run v1:db:migrate).
export default defineConfig({
  test: {
    include: ['src/**/*stack*.integration.test.ts'],
    testTimeout: 210_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});

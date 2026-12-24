import { defineConfig } from 'vitest/config';

// Every test file owns its own database, so files can run side by side.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], maxWorkers: 4, testTimeout: 30_000, hookTimeout: 30_000 },
});

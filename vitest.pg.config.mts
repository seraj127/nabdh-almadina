import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Dedicated runner for the PG-isolated verification (Group 5). The file uses
// a .pgtest.ts extension so the MAIN suite never picks it up — this config is
// the only way to run it, guaranteeing process isolation for the PostgreSQL
// Prisma client singleton.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/lib/__tests__/pg-isolated-verify.pgtest.ts'],
    cache: false,
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
});

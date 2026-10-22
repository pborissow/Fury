import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    // Runs before any test module loads: strips FURY_HOME / FURY_DB_PATH /
    // FURY_IMAGES_PATH so a developer's shell can never point the suite at a
    // real archive (docs/ticket-transcript-rearchive-cost.md §7.3).
    setupFiles: ['tests/setup/env.ts'],
  },
  resolve: {
    alias: {
      '@': __dirname,
    },
  },
});

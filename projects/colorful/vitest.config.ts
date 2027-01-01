import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    disableConsoleIntercept: true,
    include: ['tests/**/*.test.ts'],
  },
});

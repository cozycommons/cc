import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@commons': fileURLToPath(new URL('../commons/web/src', import.meta.url)) } },
  test: { include: ['tests/**/*.test.{ts,js}'] },
});

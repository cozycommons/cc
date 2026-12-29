import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

await build({
  root: path('../frontend'),
  configFile: false,
  plugins: [react()],
  base: './',
  resolve: {
    alias: [
      { find: /^\.\.?\/bridge(?:\.ts)?$/, replacement: path('./bridge.ts') },
    ],
  },
  build: {
    outDir: path('../dist-local'),
    emptyOutDir: true,
  },
});

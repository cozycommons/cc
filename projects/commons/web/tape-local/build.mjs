import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const path = (name) => fileURLToPath(new URL(name, import.meta.url));

await build({
  root: path('./'),
  configFile: false,
  publicDir: false,
  base: '/viewer/',
  resolve: {
    alias: [{ find: /^\.\/(?:engine\/)?coachBridge\.js$/, replacement: path('bridge.js') }],
  },
  build: {
    outDir: path('../../../coach-client/studio/web/viewer'),
    emptyOutDir: true,
  },
});

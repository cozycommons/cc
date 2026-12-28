import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/postcss';

const path = (relative: string) => normalizePath(fileURLToPath(new URL(relative, import.meta.url)));
const commons = path('../commons/web/src/');

export default defineConfig({
  root: path('./frontend/'),
  define: { __APP_BUILD_ID__: JSON.stringify('chefs') },
  plugins: [react(), {
    name: 'chefs-commons-adapters',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !importer.startsWith(commons) || !source.startsWith('.')) return;
      const target = normalizePath(resolve(dirname(importer), source));
      if (importer === `${commons}sousvide/SousVideApp.jsx` && target === `${commons}api.js`) {
        return path('./frontend/src/sousvideApi.js');
      }
      const adapters: Record<string, string> = {
        'api.js': 'api.js', 'components/commonsIdentity.js': 'identity.js',
        'chefs/cooks.js': 'cooks.js', 'chefs/calculations.js': 'calculations.js',
      };
      const adapter = adapters[target.slice(commons.length)];
      if (adapter) return path(`./frontend/src/${adapter}`);
    },
  }],
  resolve: {
    dedupe: ['react', 'react-dom', 'react-router-dom', 'lucide-react', '@ui-sdk/react', '@ui-sdk/core'],
    alias: [
      { find: '@commons', replacement: commons },
      { find: '@cozy/perf', replacement: path('../../packages/cozy-perf/src/') },
      { find: '@cozy/design-system', replacement: path('../../packages/design-system/') },
      { find: '@cozy/canvas/mount', replacement: path('../../packages/canvas/mount.jsx') },
      { find: '@cozy/canvas', replacement: path('../../packages/canvas/') },
    ],
  },
  css: { postcss: { plugins: [tailwind()] } },
});

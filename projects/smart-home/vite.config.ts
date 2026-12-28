import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import react from '@vitejs/plugin-react';
import { defineConfig, normalizePath } from 'vite';

const path = (relative: string) => normalizePath(fileURLToPath(new URL(relative, import.meta.url)));
const commons = path('../commons/web/src/');
// The shared pages sign in through Supabase on Commons and through the Apps edge here.
const adapters: Record<string, string> = {
  'api.js': 'api.js',
  'auth/useCozyAuth': 'useCozyAuth.js',
  'auth/useCozyAuth.js': 'useCozyAuth.js',
  'components/commonsIdentity.js': 'identity.js',
};

export default defineConfig({
  root: path('./frontend/'),
  define: { __APP_BUILD_ID__: JSON.stringify('smart-home') },
  plugins: [react(), {
    name: 'smart-home-commons-adapters',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer?.startsWith(commons) || !source.startsWith('.')) return;
      const adapter = adapters[normalizePath(resolve(dirname(importer), source)).slice(commons.length)];
      if (adapter) return path(`./frontend/src/${adapter}`);
    },
  }],
  resolve: {
    // Shared source has no node_modules of its own in CI, so every package it imports comes from this app.
    dedupe: [
      'react', 'react-dom', 'react-router-dom', 'lucide-react', '@ui-sdk/react', '@ui-sdk/core', 'three',
      'class-variance-authority', 'clsx', 'tailwind-merge',
    ],
    alias: [
      { find: '@commons', replacement: commons.replace(/\/$/, '') },
      { find: '@cozy/apartment-3d', replacement: path('../../packages/apartment-3d') },
      { find: '@cozy/design-system', replacement: path('../../packages/design-system') },
      { find: '@cozy/perf', replacement: path('../../packages/cozy-perf/src') },
      { find: /^@\//, replacement: commons },
    ],
  },
  css: { postcss: { plugins: [tailwind()] } },
});

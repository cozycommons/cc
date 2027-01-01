import { defineConfig } from 'vite';
export default defineConfig({
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@cozy/canvas/mount': new URL('../../../packages/canvas/mount.jsx', import.meta.url).pathname,
      '@cozy/canvas': new URL('../../../packages/canvas', import.meta.url).pathname,
    },
  },
  build: { outDir: 'dist-pilot', emptyOutDir: true, rollupOptions: { input: ['index.html', 'tests/browser/harness.html'] } },
});

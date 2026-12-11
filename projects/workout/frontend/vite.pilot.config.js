import { defineConfig } from 'vite';
export default defineConfig({build:{outDir:'dist-pilot',emptyOutDir:true,rollupOptions:{input:'tests/browser/harness.html'}}});

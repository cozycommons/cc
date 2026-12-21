import { defineConfig } from 'vite';
export default defineConfig({build:{outDir:'dist-pilot',emptyOutDir:true,rollupOptions:{input:['index.html','tests/browser/harness.html']}}});

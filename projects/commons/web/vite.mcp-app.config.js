import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

function checkMcpBundle() {
  return {
    name: 'check-mcp-app-bundle',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const html = bundle['mcp-view.html']?.source;
        if (Object.keys(bundle).length !== 1 || typeof html !== 'string'
          || /<script\b[^>]*\bsrc\s*=|<link\b|\b(?:url\(\s*['"]?|@import\s+['"])(?:https?:)?\/\//i.test(html)) {
          this.error('The MCP view must be one HTML file with inline scripts and styles.');
        }
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), viteSingleFile(), checkMcpBundle()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@cozy/design-system': fileURLToPath(new URL('../../../packages/design-system', import.meta.url)),
    },
  },
  publicDir: false,
  build: {
    outDir: 'dist-mcp-app',
    rollupOptions: {
      input: fileURLToPath(new URL('./mcp-view.html', import.meta.url)),
      output: { inlineDynamicImports: true },
    },
  },
});

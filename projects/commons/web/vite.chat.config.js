import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

function checkChatBundle() {
  const renderer = /\/node_modules\/@json-render\//;
  const charts = /\/node_modules\/recharts\//;

  return {
    name: 'check-chat-bundle',
    generateBundle(_options, bundle) {
      function staticModules(entries) {
        const visited = new Set();
        const modules = new Set();
        while (entries.length) {
          const chunk = bundle[entries.pop()];
          if (chunk?.type !== 'chunk' || visited.has(chunk)) continue;
          visited.add(chunk);
          for (const id of chunk.moduleIds) modules.add(id);
          entries.push(...chunk.imports);
        }
        return [...modules];
      }

      const chunks = Object.values(bundle).filter(asset => asset.type === 'chunk');
      const entryModules = staticModules(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName));
      if (entryModules.some(id => renderer.test(id) || charts.test(id))) {
        this.error('The initial Chat bundle must load without json-render or Recharts.');
      }

      const cozyChunk = chunks.find(chunk => chunk.facadeModuleId?.endsWith('/json-render/CozyView.jsx'));
      const chartChunk = chunks.find(chunk => chunk.facadeModuleId?.endsWith('/json-render/BarChartView.jsx'));
      if (!cozyChunk?.isDynamicEntry || !chartChunk?.isDynamicEntry || !staticModules([chartChunk.fileName]).some(id => charts.test(id))) {
        this.error('Chat must include separate lazy entries for CozyView and Recharts.');
      }
      const cozyModules = staticModules([cozyChunk.fileName]);
      if (!cozyModules.some(id => renderer.test(id)) || cozyModules.some(id => charts.test(id))) {
        this.error('CozyView must load json-render without loading Recharts.');
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), checkChatBundle()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "@cozy/design-system": fileURLToPath(new URL('../../../packages/design-system', import.meta.url)),
    },
  },
  publicDir: false,
  build: {
    outDir: 'dist-chat',
    assetsDir: 'chat-assets',
    rollupOptions: {
      input: fileURLToPath(new URL('./chat.html', import.meta.url)),
      output: {
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
        },
      },
    },
  },
});

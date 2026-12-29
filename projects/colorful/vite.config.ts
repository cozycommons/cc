import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'frontend',
  plugins: [react()],
  server: {
    fs: {
      allow: ['..', '../../..'],
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});

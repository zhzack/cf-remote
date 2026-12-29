import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5176,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    esbuildOptions: {
      target: 'esnext',
    },
  },
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/@novnc/novnc/')) return 'novnc';
          if (normalized.includes('/node_modules/guacamole-common-js/')) return 'guac';
          if (normalized.includes('/node_modules/@xterm/')) return 'xterm';
          if (normalized.includes('/node_modules/lucide-react/')) return 'lucide';
        },
      },
    },
  },
});

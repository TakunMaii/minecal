import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies /api to the sync server so the browser sees one origin,
// exactly as it will in production behind the tunnel.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5199,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8477',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // The Tauri shell embeds this build, and the server serves it to mobile.
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
  },
  clearScreen: false,
});

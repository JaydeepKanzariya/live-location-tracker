import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const gatewayTarget = process.env['VITE_GATEWAY_URL'] ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: Number(process.env['VITE_PORT'] ?? 5173),
    strictPort: true,
    // Proxy auth, REST API, and Socket.IO to the Fastify gateway so the browser
    // sees one origin (required for HttpOnly SameSite=Lax session cookies).
    proxy: {
      '/auth': {
        target: gatewayTarget,
        changeOrigin: false,
      },
      '/api': {
        target: gatewayTarget,
        changeOrigin: false,
      },
      '/socket.io': {
        target: gatewayTarget,
        ws: true,
        changeOrigin: false,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          leaflet: ['leaflet', 'react-leaflet'],
          socket: ['socket.io-client'],
          motion: ['motion'],
        },
      },
    },
  },
});

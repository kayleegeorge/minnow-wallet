import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import manifest from './public/manifest.json';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    target: `chrome${manifest.minimum_chrome_version}`,
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        popup: resolve(__dirname, 'popup.html'),
        approval: resolve(__dirname, 'approval.html'),
        options: resolve(__dirname, 'options.html'),
      },
    },
  },
});

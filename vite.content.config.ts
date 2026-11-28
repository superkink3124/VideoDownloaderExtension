import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: fileURLToPath(new URL('./src/content/detector.ts', import.meta.url)),
      name: 'VideoDownloaderContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
  },
});

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: fileURLToPath(new URL('./src/content/youtubeMain.ts', import.meta.url)),
      name: 'VideoDownloaderYoutubeMain',
      formats: ['iife'],
      fileName: () => 'youtube-main.js',
    },
  },
});

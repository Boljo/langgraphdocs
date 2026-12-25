import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://boljo.github.io',
  base: '/langgraphdocs',
  trailingSlash: 'always',
  output: 'static',
  build: {
    format: 'directory',
  },
  compressHTML: false,
  vite: {
    build: {
      assetsInlineLimit: 0,
      chunkSizeWarningLimit: 1600,
    },
  },
});

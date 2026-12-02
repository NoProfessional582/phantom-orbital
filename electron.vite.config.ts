import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: { build: { rollupOptions: { input: 'src/main/index.ts' } } },
  preload: { build: { rollupOptions: { input: { index: 'src/preload/index.ts', accounts: 'src/preload/accounts.ts' }, output: { format: 'cjs', entryFileNames: '[name].cjs' } } } },
  renderer: { root: 'src/renderer', build: { rollupOptions: { input: { index: 'src/renderer/index.html', gallery: 'src/renderer/gallery.html', accounts: 'src/renderer/accounts.html' } } } }
})

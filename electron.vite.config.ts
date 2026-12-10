import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    build: {
      // node-pty is a native addon: never bundle it.
      rollupOptions: { external: ['node-pty'] },
    },
    resolve: { alias },
  },
  preload: {
    build: {
      rollupOptions: {
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
    resolve: { alias },
  },
  renderer: {
    plugins: [react()],
    resolve: { alias },
  },
})

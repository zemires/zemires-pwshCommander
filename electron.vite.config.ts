import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    build: {
      // node-pty is a native addon: never bundle it. electron-updater (CommonJS, lazy requires) ships
      // as a runtime dependency too.
      rollupOptions: { external: ['node-pty', 'electron-updater'] },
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

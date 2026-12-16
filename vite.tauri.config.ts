// Renderer-only build for the Tauri prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// The Electron build keeps using electron.vite.config.ts.
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Tauri sends its own CSP (tauri.conf.json `app.security.csp`, with the IPC origins added). The
// <meta> policy in index.html would block Tauri's IPC, so it is left out of this build.
const dropMetaCsp: Plugin = {
  name: 'drop-meta-csp',
  transformIndexHtml: (html) => html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>\s*/i, ''),
}

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  plugins: [react(), dropMetaCsp],
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  clearScreen: false,
  server: { port: 5174, strictPort: true },
  build: {
    outDir: resolve(import.meta.dirname, 'out/tauri'),
    emptyOutDir: true,
    target: 'es2023',
  },
})

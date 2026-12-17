import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Unit tests: the renderer's and shared pure logic (next to it), and the Node-side tests in tests/.
export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/*.int.test.ts', 'node_modules/**'],
    environment: 'node',
  },
})

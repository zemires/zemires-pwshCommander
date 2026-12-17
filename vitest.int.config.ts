import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Integration tests: spawn real pwsh.exe under ConPTY with the built bridge (resources/bridge).
export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  test: {
    include: ['tests/**/*.int.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30000,
  },
})

// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Integration tests: spawn real pwsh.exe under ConPTY with the built bridge (resources/bridge). Each file starts
// its own session in its own temporary folders, so files run in parallel (one worker each, at most 4: every
// session is a pwsh with its runspace pool). What they share: the PcMem fixture, built once by globalSetup.ts,
// and the Windows clipboard, taken with withClipboard (tests/int/helpers.ts).
export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  test: {
    include: ['tests/**/*.int.test.ts'],
    environment: 'node',
    globalSetup: ['tests/int/globalSetup.ts'],
    maxWorkers: Math.min(4, availableParallelism()),
    testTimeout: 30000,
  },
})

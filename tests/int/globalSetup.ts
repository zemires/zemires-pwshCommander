// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Runs once before the integration test files, which run in parallel: builds what several of them share, so no two
// files build it at the same time.
// Also gives every test a home folder of its own for the agent skill (AgentSkill.cs), so none touches the user's
// ~\.claude and ~\.agents.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMemStoreProject } from './helpers'

export default function setup(): () => void {
  const home = mkdtempSync(join(tmpdir(), 'pwshcmd-home-'))
  process.env.PWSHCMD_TEST_HOME = home
  buildMemStoreProject()
  return () => rmSync(home, { recursive: true, force: true })
}

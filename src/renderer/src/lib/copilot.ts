// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Settings → Agent for GitHub Copilot: texts for its runtime and sign-in state. Pure.
import { megabytes, type CopilotRuntime, type CopilotStatus } from '@shared/agent'

/** One line about the runtime. */
export function runtimeText(r: CopilotRuntime): string {
  switch (r.state) {
    case 'missing':
      return `GitHub Copilot needs its runtime (${r.version}, ${megabytes(r.size)} download, from GitHub's release).`
    case 'outdated':
      return `Runtime ${r.installed} is installed; this version of pwshCommander needs ${r.version} (${megabytes(r.size)}).`
    case 'installing':
      return r.verifying ? 'Checking and unpacking…' : `Downloading… ${megabytes(r.received)} of ${megabytes(r.total)}`
    case 'ready':
      return `Runtime ${r.version} installed.`
  }
}

/** The download's share done, 0–1, while installing. */
export const runtimeProgress = (r: CopilotRuntime): number | null =>
  r.state === 'installing' ? (r.verifying ? 1 : r.total > 0 ? Math.min(1, r.received / r.total) : 0) : null

/** One line about the account. */
export function accountText(s: CopilotStatus): string {
  if (s.error) return s.error
  if (s.runtime.state !== 'ready') return ''
  if (!s.signedIn) return 'Not signed in. Copilot Free, Pro, Business and Enterprise work; your plan decides the models.'
  return [`Signed in as ${s.login ?? 'unknown'}.`, s.quota].filter(Boolean).join(' ')
}

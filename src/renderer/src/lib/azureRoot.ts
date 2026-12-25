// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** The root of the Azure plugin's drive, where new folders are saved connections (F7 asks for their address). */
export function isAzureRoot(p: { provider: string; path: string }): boolean {
  return p.provider === 'Azure' && /^az:[\\/]*$/i.test(p.path)
}

/** F8 on saved connections (`Az:\\#name`) only: the question, since nothing in Azure goes. Null for anything else. */
export function removeConnectionQuestion(p: { provider: string; path: string }, names: string[]): string | null {
  if (!isAzureRoot(p) || names.length === 0 || !names.every((n) => n.startsWith('#'))) return null
  const what = names.length === 1 ? `the saved connection "${names[0]}"` : `${names.length} saved connections`
  return `Remove ${what}? Nothing in Azure is deleted.`
}

/** The folder a connection of that name gets (`#backup`), for the cursor after F7. */
export function connectionFolder(name: string): string {
  return '#' + name.trim().replace(/^#/, '')
}

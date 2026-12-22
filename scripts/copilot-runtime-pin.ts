// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Writes src-tauri/copilot-runtime.json, the GitHub Copilot runtime the app downloads on demand (#125), from the
// copilot-sdk crate in Cargo.lock: its cli-version-in-process.txt names the runtime version and each platform's
// SHA-256; the size and URL come from that GitHub release. Run after updating the crate:
//   node scripts/copilot-runtime-pin.ts
// A Rust test (runtime.rs `the_pin_matches_the_copilot_sdk_crate`) fails until the pin matches the crate.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const PLATFORMS = ['win32-x64', 'win32-arm64'] as const

export interface RuntimePin {
  $comment: string
  version: string
  assets: Record<string, { url: string; sha256: string; size: number }>
}

/** The crate's `key=value` lines. */
export function parseCrateVersions(text: string): { version: string; hashes: Record<string, string> } {
  const fields = new Map(
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()] as const),
  )
  const version = fields.get('version')
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('cli-version-in-process.txt: no runtime version')
  const hashes: Record<string, string> = {}
  for (const p of PLATFORMS) {
    const h = fields.get(`copilot-${p}`)
    if (!h || !/^[0-9a-f]{64}$/i.test(h)) throw new Error(`cli-version-in-process.txt: no SHA-256 for ${p}`)
    hashes[p] = h.toLowerCase()
  }
  return { version, hashes }
}

export const assetName = (version: string, platform: string): string => `github-copilot-${version}-${platform}.tgz`
export const assetUrl = (version: string, platform: string): string =>
  `https://github.com/github/copilot-cli/releases/download/v${version}/${assetName(version, platform)}`

/** The pin from the crate's versions and the release's asset sizes (by asset name). */
export function buildPin(crate: { version: string; hashes: Record<string, string> }, sizes: Record<string, number>): RuntimePin {
  const assets: RuntimePin['assets'] = {}
  for (const p of PLATFORMS) {
    const size = sizes[assetName(crate.version, p)]
    if (!size) throw new Error(`release v${crate.version} has no ${assetName(crate.version, p)}`)
    assets[p] = { url: assetUrl(crate.version, p), sha256: crate.hashes[p], size }
  }
  return {
    $comment:
      "GitHub Copilot's runtime, downloaded on demand (src/agent/copilot/runtime.rs). Written by scripts/copilot-runtime-pin.ts from the copilot-sdk crate's cli-version-in-process.txt; a Rust test keeps it equal to the crate. The app accepts only these hashes.",
    version: crate.version,
    assets,
  }
}

async function main(): Promise<void> {
  const meta = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version', '1', '--manifest-path', 'src-tauri/Cargo.toml'], { encoding: 'utf8', maxBuffer: 64 << 20 }),
  ) as { packages: { name: string; manifest_path: string }[] }
  const sdk = meta.packages.find((p) => p.name === 'copilot-sdk')
  if (!sdk) throw new Error('copilot-sdk is not in src-tauri/Cargo.lock')
  const crate = parseCrateVersions(readFileSync(join(dirname(sdk.manifest_path), 'cli-version-in-process.txt'), 'utf8'))
  const res = await fetch(`https://api.github.com/repos/github/copilot-cli/releases/tags/v${crate.version}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'pwshCommander-build' },
  })
  if (!res.ok) throw new Error(`GitHub release v${crate.version}: ${res.status}`)
  const release = (await res.json()) as { assets: { name: string; size: number }[] }
  const sizes = Object.fromEntries(release.assets.map((a) => [a.name, a.size]))
  writeFileSync('src-tauri/copilot-runtime.json', `${JSON.stringify(buildPin(crate, sizes), null, 2)}\n`)
  console.log(`src-tauri/copilot-runtime.json: runtime ${crate.version}`)
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) await main()

// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Writes the Tauri update feed (tauri-plugin-updater's static `latest.json`) for one signed NSIS build:
//   node scripts/tauri-feed.ts <out dir> <feed url> [bundle dir]
// It copies the installer into <out dir> as pwshCommander-Setup-<version>.exe (Electron's name, in the same
// folder: from the switch on, both apps' feeds name this installer) and writes latest.json next to it, with
// the minisign signature `tauri build` wrote as <installer>.sig (createUpdaterArtifacts, needs
// TAURI_SIGNING_PRIVATE_KEY). The app checks that signature against tauri.conf.json's updater pubkey.
//
// It also writes latest.yml, electron-updater's feed, for installs of the Electron build: they find the same
// installer there, check its SHA-512 and Authenticode publisher, and run it, which replaces them
// (docs/design/plans/2026-12-17-installer-switch.md). No blockmap: electron-updater then downloads the whole
// installer instead of a differential update against an Electron one.

import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Feed {
  version: string
  notes: string
  pub_date: string
  platforms: Record<string, { signature: string; url: string }>
}

/** The installer's version from its bundle name, `<product>_<version>_x64-setup.exe`. */
export function installerVersion(fileName: string): string | undefined {
  return /_(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)_x64-setup\.exe$/.exec(fileName)?.[1]
}

export function feedName(version: string): string {
  return `pwshCommander-Setup-${version}.exe`
}

export function buildFeed(version: string, signature: string, feedUrl: string, date: Date): Feed {
  const url = `${feedUrl.replace(/\/+$/, '')}/${feedName(version)}`
  return { version, notes: '', pub_date: date.toISOString(), platforms: { 'windows-x86_64': { signature: signature.trim(), url } } }
}

/** electron-updater's latest.yml, as electron-builder writes it for an NSIS installer (sha512 in base64). */
export function buildElectronFeed(version: string, installer: Buffer, date: Date): string {
  const name = feedName(version)
  const sha512 = createHash('sha512').update(installer).digest('base64')
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sha512}`,
    `    size: ${installer.length}`,
    `path: ${name}`,
    `sha512: ${sha512}`,
    `releaseDate: '${date.toISOString()}'`,
    '',
  ].join('\n')
}

function main(): void {
  const [out, feedUrl, bundle = 'src-tauri/target/release/bundle/nsis'] = process.argv.slice(2)
  if (!out || !feedUrl) throw new Error('usage: node scripts/tauri-feed.ts <out dir> <feed url> [bundle dir]')
  const installers = readdirSync(bundle).filter((n) => installerVersion(n))
  if (installers.length !== 1) throw new Error(`expected one installer in ${bundle}, found ${installers.length}`)
  const name = installers[0]
  const version = installerVersion(name)!
  const signature = readFileSync(join(bundle, `${name}.sig`), 'utf8')
  mkdirSync(out, { recursive: true })
  copyFileSync(join(bundle, name), join(out, feedName(version)))
  const now = new Date()
  writeFileSync(join(out, 'latest.json'), `${JSON.stringify(buildFeed(version, signature, feedUrl, now), null, 2)}\n`)
  writeFileSync(join(out, 'latest.yml'), buildElectronFeed(version, readFileSync(join(out, feedName(version))), now))
  console.log(`${feedName(version)}, latest.json and latest.yml (${version}) in ${out}`)
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) main()

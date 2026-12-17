// Third-party notices: `node scripts/notices.ts` writes resources/THIRD_PARTY_NOTICES.txt (shipped as an extra
// resource, opened from the About dialog) from the license files of every package the app ships, plus the
// parts that are not npm packages. `--check` only compares. src/main/notices.test.ts keeps the committed file
// current and makes every new devDependency say whether it is bundled into the app.
// `--tauri` does the same for the Tauri build (resources/THIRD_PARTY_NOTICES.tauri.txt, bundled as
// THIRD_PARTY_NOTICES.txt): the page's npm packages and the Rust crates the app is built from (cargo
// metadata, so it needs cargo); ci.yml and release.yml check it.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** devDependencies that Vite bundles into the renderer (or main), so they ship. */
export const BUNDLED = [
  '@xterm/addon-fit',
  '@xterm/addon-unicode11',
  '@xterm/addon-webgl',
  '@xterm/xterm',
  'highlight.js',
  'react',
  'react-dom',
  'react-markdown',
  'remark-gfm',
]

/** devDependencies used only to build, test or lint: nothing of them ships. Electron is listed apart. */
export const BUILD_ONLY = [
  // Tauri build (src-tauri): not in the Electron app. @tauri-apps/api is bundled into the Tauri build's page
  // and listed in TAURI_BUNDLED for its notices.
  '@tauri-apps/api',
  '@tauri-apps/cli',
  '@types/node',
  '@types/react',
  '@types/react-dom',
  '@vitejs/plugin-react',
  'electron',
  'electron-builder',
  'electron-vite',
  'oxlint',
  'typescript',
  'vite',
  'vitest',
]

export const NOTICES_FILE = 'resources/THIRD_PARTY_NOTICES.txt'
export const TAURI_NOTICES_FILE = 'resources/THIRD_PARTY_NOTICES.tauri.txt'

/** npm packages in the Tauri build's page: the renderer's and Tauri's API. Nothing of `dependencies` ships there. */
export const TAURI_BUNDLED = [...BUNDLED, '@tauri-apps/api']

/** The Rust target the Tauri app is built for. */
const TAURI_TARGET = 'x86_64-pc-windows-msvc'

interface Pkg {
  name: string
  version: string
  license: string
  texts: string[]
  author: string
}

function clean(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim()
}

function packageDir(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const json = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(json)) return dirname(realpathSync(json))
    if (dirname(dir) === dir) return null
  }
}

function licenseOf(json: Record<string, unknown>): string {
  const l = json.license ?? json.licenses
  if (typeof l === 'string') return l
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : (x as { type: string }).type)).join(' OR ')
  if (l && typeof l === 'object') return String((l as { type: string }).type)
  return 'UNKNOWN'
}

/** The packages reachable from the roots through dependencies (and installed optional ones). */
export function shippedPackages(root: string, roots: string[]): Pkg[] {
  const seen = new Map<string, Pkg>()
  const walk = (name: string, from: string, optional: boolean): void => {
    const dir = packageDir(name, from)
    if (!dir) {
      if (optional) return
      throw new Error(`notices: ${name} is not installed (from ${from})`)
    }
    const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, never>
    const key = `${json.name}@${json.version}`
    if (seen.has(key)) return
    const author = json.author as unknown
    const pkg: Pkg = {
      name: json.name,
      version: json.version,
      license: licenseOf(json),
      texts: readdirSync(dir)
        .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
        .sort()
        .map((f) => clean(readFileSync(join(dir, f), 'utf8'))),
      author: typeof author === 'string' ? author : ((author as { name?: string } | undefined)?.name ?? ''),
    }
    seen.set(key, pkg)
    for (const dep of Object.keys(json.dependencies ?? {})) walk(dep, dir, false)
    for (const dep of Object.keys(json.optionalDependencies ?? {})) walk(dep, dir, true)
  }
  for (const name of roots) walk(name, root, false)
  // Type declarations carry no code into the app.
  return [...seen.values()]
    .filter((p) => !p.name.startsWith('@types/'))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

const RULE = '-'.repeat(78)

function section(title: string, license: string, body: string): string {
  return `${RULE}\n${title}\nLicense: ${license}\n${RULE}\n\n${body}\n`
}

/** The whole notices text (LF line ends). */
export function buildNotices(root: string): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const packages = shippedPackages(root, [...Object.keys(pkg.dependencies), ...BUNDLED])
  const parts: string[] = []
  parts.push(
    [
      'pwshCommander third-party notices',
      '',
      'pwshCommander is © zemires GmbH. It includes the third-party software listed below; each part is',
      'licensed under its own terms, reproduced here.',
      '',
      'Electron and Chromium: pwshCommander runs on Electron (MIT), which contains Chromium and its',
      'components under their own licenses: BSD-3-Clause and other permissive licenses, the GNU Lesser',
      'General Public License 2.1 (FFmpeg, in ffmpeg.dll), the Mozilla Public License 2.0 and others.',
      'Their full texts ship in the installation folder as LICENSE.electron.txt and LICENSES.chromium.html.',
      'ffmpeg.dll is a separate library that can be replaced by a compatible build. Their source code is',
      'available at https://github.com/electron/electron and https://source.chromium.org/chromium',
      "(FFmpeg's in third_party/ffmpeg).",
      '',
    ].join('\n'),
  )

  const font = clean(readFileSync(join(root, 'src/renderer/src/design-system/fonts/StackSansText-OFL.txt'), 'utf8'))
  parts.push(section('Stack Sans Text (font)', 'OFL-1.1', font))

  const winpty = clean(readFileSync(join(packageDir('node-pty', root)!, 'deps/winpty/LICENSE'), 'utf8'))
  parts.push(section('winpty (winpty.dll, winpty-agent.exe, shipped with node-pty)', 'MIT', winpty))

  for (const p of packages) {
    const body = p.texts.length
      ? p.texts.join(`\n\n`)
      : `The package ships no license file. Its package.json states the ${p.license} license${p.author ? `, author ${p.author}` : ''}.`
    parts.push(section(`${p.name} ${p.version}`, p.license, body))
  }
  return parts.join('\n')
}

interface Crate {
  name: string
  version: string
  license: string
  texts: string[]
  repository: string
}

interface CargoMetadata {
  packages: { id: string; name: string; version: string; license: string | null; repository: string | null; manifest_path: string }[]
  resolve: { root: string; nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[] }
}

/**
 * The crates the Tauri app is built from: everything reachable from src-tauri through normal dependencies on
 * the app's target (proc macros included; build scripts' and tests' dependencies are not).
 */
export function shippedCrates(root: string): Crate[] {
  const json = execFileSync(
    'cargo',
    ['metadata', '--format-version', '1', '--locked', '--filter-platform', TAURI_TARGET, '--manifest-path', join(root, 'src-tauri', 'Cargo.toml')],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  )
  const meta = JSON.parse(json) as CargoMetadata
  const packages = new Map(meta.packages.map((p) => [p.id, p]))
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]))
  const seen = new Set<string>()
  const walk = (id: string): void => {
    for (const d of nodes.get(id)?.deps ?? []) {
      if (seen.has(d.pkg) || !d.dep_kinds.some((k) => k.kind === null)) continue
      seen.add(d.pkg)
      walk(d.pkg)
    }
  }
  walk(meta.resolve.root)
  return [...seen]
    .map((id) => {
      const p = packages.get(id)!
      const dir = dirname(p.manifest_path)
      return {
        name: p.name,
        version: p.version,
        license: p.license ?? 'UNKNOWN',
        texts: readdirSync(dir)
          .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
          .sort()
          .map((f) => clean(readFileSync(join(dir, f), 'utf8'))),
        repository: p.repository ?? '',
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/** Names wrapped to the rule's width. */
function wrapList(names: string[]): string {
  const lines: string[] = []
  let line = ''
  for (const n of names) {
    if (line && line.length + n.length + 2 > RULE.length) {
      lines.push(`${line},`)
      line = n
    } else line = line ? `${line}, ${n}` : n
  }
  return [...lines, line].join('\n')
}

// ConPTY ships with node-pty (third_party/conpty), from Microsoft's Windows Terminal; its license is not in
// the npm package.
const CONPTY_LICENSE = `MIT License

Copyright (c) Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

/** The Tauri build's notices text (LF line ends). Crates sharing a license text get it once. */
export function buildTauriNotices(root: string): string {
  const parts: string[] = []
  parts.push(
    [
      'pwshCommander third-party notices',
      '',
      'pwshCommander is © zemires GmbH. It includes the third-party software listed below; each part is',
      'licensed under its own terms, reproduced here.',
      '',
      'Microsoft Edge WebView2: pwshCommander shows its window with WebView2, which is part of Windows',
      '(Microsoft Edge WebView2 Runtime) and is not included in pwshCommander; where it is missing, the',
      "installer downloads Microsoft's installer for it. It comes under Microsoft's own license terms.",
      '',
    ].join('\n'),
  )

  const font = clean(readFileSync(join(root, 'src/renderer/src/design-system/fonts/StackSansText-OFL.txt'), 'utf8'))
  parts.push(section('Stack Sans Text (font)', 'OFL-1.1', font))
  parts.push(section("ConPTY (conpty.dll, OpenConsole.exe, from Microsoft's Windows Terminal, shipped with node-pty)", 'MIT', CONPTY_LICENSE))

  for (const p of shippedPackages(root, TAURI_BUNDLED)) {
    const body = p.texts.length
      ? p.texts.join(`\n\n`)
      : `The package ships no license file. Its package.json states the ${p.license} license${p.author ? `, author ${p.author}` : ''}.`
    parts.push(section(`${p.name} ${p.version}`, p.license, body))
  }

  // Rust crates: each distinct license text once, with every crate that ships it.
  const crates = shippedCrates(root)
  const byText = new Map<string, { crates: string[]; licenses: Set<string> }>()
  const bare: string[] = []
  for (const c of crates) {
    const id = `${c.name} ${c.version}`
    if (!c.texts.length) {
      bare.push(`${id}: ${c.license}${c.repository ? `, ${c.repository}` : ''}`)
      continue
    }
    for (const text of c.texts) {
      const entry = byText.get(text) ?? { crates: [], licenses: new Set<string>() }
      entry.crates.push(id)
      entry.licenses.add(c.license)
      byText.set(text, entry)
    }
  }
  parts.push(
    [
      RULE,
      `Rust crates (${crates.length})`,
      RULE,
      '',
      'pwshCommander is built from the Rust crates below. Each license text follows once, with the crates that',
      'ship it.',
      '',
    ].join('\n'),
  )
  for (const [text, e] of byText) parts.push(section(wrapList(e.crates), [...e.licenses].sort().join('; '), text))
  if (bare.length) {
    parts.push(
      section(
        'Crates that ship no license file',
        'as stated',
        `These crates publish no license file in their package. Their Cargo.toml states the license below; the\nlicense text is in the repository named.\n\n${bare.join('\n')}`,
      ),
    )
  }
  return parts.join('\n')
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const tauri = process.argv.includes('--tauri')
  const name = tauri ? TAURI_NOTICES_FILE : NOTICES_FILE
  const file = join(root, name)
  const text = tauri ? buildTauriNotices(root) : buildNotices(root)
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : ''
    if (current !== text) {
      console.error(`${name} is out of date: run pnpm notices${tauri ? ':tauri' : ''}`)
      process.exit(1)
    }
  } else {
    writeFileSync(file, text)
    console.log(`Wrote ${name}`)
  }
}

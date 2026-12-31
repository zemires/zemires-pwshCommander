// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Third-party notices: `node scripts/notices.ts` writes resources/THIRD_PARTY_NOTICES.txt (bundled next to the
// exe, opened from the About dialog): the license files of the npm packages bundled into the page, of the Rust
// crates the app is built from (cargo metadata, so it needs cargo), and of the parts that are neither (font,
// ConPTY, SharpCompress, the SFTP plugin's SSH.NET), plus a WebView2 note. `--check` only compares; ci.yml and release.yml run it.
// `--sbom <dir> [--version <v>]` writes the same parts as an SBOM instead (#146, scripts/sbom.ts):
// pwshCommander-<v>.spdx.json and pwshCommander-<v>.cdx.json; release.yml attaches them to the release.
// tests/notices.test.ts makes every new devDependency say whether it is bundled into the app.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cargoPurl, cycloneDxBom, npmPurl, spdxDocument, type SbomComponent, type SbomInput } from './sbom.ts'

/** devDependencies that Vite bundles into the page, so they ship. */
export const BUNDLED = [
  '@tauri-apps/api',
  '@xterm/addon-fit',
  '@xterm/addon-unicode11',
  '@xterm/addon-webgl',
  '@xterm/xterm',
  'highlight.js',
  'mermaid',
  'react',
  'react-dom',
  'react-markdown',
  'remark-gfm',
]

/** devDependencies used only to build, test or lint: nothing of them ships (ConPTY's files are listed apart). */
export const BUILD_ONLY = [
  '@tauri-apps/cli',
  '@types/node',
  '@types/react',
  '@types/react-dom',
  // The SFTP integration tests' server (tests/fixtures/fakeSftp.ts).
  '@types/ssh2',
  '@vitejs/plugin-react',
  // The integration tests' pwsh sessions; the app bundles only its ConPTY files (tauri.conf.json resources).
  'node-pty',
  'oxlint',
  'ssh2',
  'typescript',
  'vite',
  'vitest',
]

export const NOTICES_FILE = 'resources/THIRD_PARTY_NOTICES.txt'

/** The Rust target the app is built for. */
const TAURI_TARGET = 'x86_64-pc-windows-msvc'

interface Pkg {
  name: string
  version: string
  license: string
  texts: string[]
  author: string
  /** `name@version` of the packages it depends on (shipped ones). */
  deps: string[]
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
  const walk = (name: string, from: string, optional: boolean): string | null => {
    const dir = packageDir(name, from)
    if (!dir) {
      if (optional) return null
      throw new Error(`notices: ${name} is not installed (from ${from})`)
    }
    const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, never>
    const key = `${json.name}@${json.version}`
    if (seen.has(key)) return key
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
      deps: [],
    }
    seen.set(key, pkg)
    for (const dep of Object.keys(json.dependencies ?? {})) pkg.deps.push(walk(dep, dir, false)!)
    for (const dep of Object.keys(json.optionalDependencies ?? {})) {
      const k = walk(dep, dir, true)
      if (k) pkg.deps.push(k)
    }
    return key
  }
  for (const name of roots) walk(name, root, false)
  // Type declarations carry no code into the app.
  const types = (n: string): boolean => n.startsWith('@types/')
  return [...seen.values()]
    .filter((p) => !types(p.name))
    .map((p) => ({ ...p, deps: [...new Set(p.deps)].filter((d) => !types(d)).sort() }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/** `name@version` of the installed package `name` (resolved from the project root). */
function rootKey(root: string, name: string): string {
  const json = JSON.parse(readFileSync(join(packageDir(name, root)!, 'package.json'), 'utf8')) as { name: string; version: string }
  return `${json.name}@${json.version}`
}

const RULE = '-'.repeat(78)

function section(title: string, license: string, body: string): string {
  return `${RULE}\n${title}\nLicense: ${license}\n${RULE}\n\n${body}\n`
}

interface Crate {
  name: string
  /** The crate's folder in cargo's registry. */
  dir: string
  version: string
  license: string
  texts: string[]
  repository: string
  /** `name@version` of the crates it depends on (normal dependencies). */
  deps: string[]
}

interface CargoMetadata {
  packages: { id: string; name: string; version: string; license: string | null; repository: string | null; manifest_path: string }[]
  resolve: { root: string; nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[] }
}

/**
 * The crates the Tauri app is built from: everything reachable from src-tauri through normal dependencies on
 * the app's target (proc macros included; build scripts' and tests' dependencies are not).
 */
export function shippedCrates(root: string): { crates: Crate[]; direct: string[] } {
  const json = execFileSync(
    'cargo',
    ['metadata', '--format-version', '1', '--locked', '--filter-platform', TAURI_TARGET, '--manifest-path', join(root, 'src-tauri', 'Cargo.toml')],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  )
  const meta = JSON.parse(json) as CargoMetadata
  const packages = new Map(meta.packages.map((p) => [p.id, p]))
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]))
  const normal = (id: string): string[] =>
    (nodes.get(id)?.deps ?? []).filter((d) => d.dep_kinds.some((k) => k.kind === null)).map((d) => d.pkg)
  const key = (id: string): string => `${packages.get(id)!.name}@${packages.get(id)!.version}`
  const seen = new Set<string>()
  const walk = (id: string): void => {
    for (const d of normal(id)) {
      if (seen.has(d)) continue
      seen.add(d)
      walk(d)
    }
  }
  walk(meta.resolve.root)
  const crates = [...seen]
    .map((id) => {
      const p = packages.get(id)!
      const dir = dirname(p.manifest_path)
      return {
        name: p.name,
        dir,
        version: p.version,
        license: p.license ?? 'UNKNOWN',
        texts: readdirSync(dir)
          .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
          .sort()
          .map((f) => clean(readFileSync(join(dir, f), 'utf8'))),
        repository: p.repository ?? '',
        deps: [...new Set(normal(id).map(key))].sort(),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  return { crates, direct: [...new Set(normal(meta.resolve.root).map(key))].sort() }
}

/**
 * C libraries some crates bring along and build into the exe. Their licences are in the crate's subfolders and
 * differ from the crate's own; `texts` are paths in the crate.
 */
const NATIVE_SOURCES: { crate: string; title: string; license: string; texts: string[] }[] = [
  // Its COPYING also holds the terms of the code it bundles (PCRE2, zlib, xdiff…), except llhttp's.
  { crate: 'libgit2-sys', title: 'libgit2', license: 'GPL-2.0-only with a linking exception', texts: ['libgit2/COPYING', 'libgit2/deps/llhttp/LICENSE-MIT'] },
  { crate: 'libz-sys', title: 'zlib', license: 'Zlib', texts: ['src/zlib/LICENSE'] },
  { crate: 'lmdb-master-sys', title: 'LMDB', license: 'OLDAP-2.8', texts: ['lmdb/libraries/liblmdb/COPYRIGHT', 'lmdb/libraries/liblmdb/LICENSE'] },
]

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

// The agent pane's provider marks (src/renderer/src/lib/providerIcons.ts) are path data copied from these
// icon sets; keep the versions in step with that file.
const LOBE_ICONS_VERSION = '1.107.0'
const SIMPLE_ICONS_VERSION = '16.41.0'
const LOBE_ICONS_LICENSE = `MIT License

Copyright (c) 2023 LobeHub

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
const SIMPLE_ICONS_NOTE = `The Claude and Ollama marks come from Simple Icons (https://simpleicons.org), dedicated to the
public domain under CC0 1.0 Universal. The marks are trademarks of their owners and identify their
services only.`

// SharpCompress ships next to the bridge (7z, RAR, bzip2, xz, zstd). Its package holds no license file: this is
// LICENSE.txt of its repository, and the paragraph UnRAR's license asks to be passed on with its decoder.
const SHARPCOMPRESS_LICENSE = `The MIT License (MIT)

Copyright (c) 2014  Adam Hathcock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

SharpCompress's RAR decoder is based on the UnRAR source code by Alexander
Roshal, whose terms are:

   UnRAR source code may be used in any software to handle
   RAR archives without limitations free of charge, but cannot be
   used to develop RAR (WinRAR) compatible archiver and to
   re-create RAR compression algorithm, which is proprietary.
   Distribution of modified UnRAR source code in separate form
   or as a part of other software is permitted, provided that
   full text of this paragraph, starting from "UnRAR source code"
   words, is included in license, or in documentation if license
   is not available, and in source code comments of resulting package.`

// SSH.NET ships in the SFTP plugin's folder with what it needs. Its package holds no license file: this is LICENSE of
// its repository; the others are the packages' own.
const SSHNET_LICENSE = `MIT License

Copyright (c) Renci, Oleg Kapeljushnik, Gert Driesen and contributors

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
const BOUNCYCASTLE_LICENSE = `MIT License (https://opensource.org/licenses/MIT)

Copyright (c) 2000-2026 The Legion of the Bouncy Castle Inc. (https://www.bouncycastle.org).
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sub license, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions: The above copyright notice and this
permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`
const DOTNET_LICENSE = `MIT License

Copyright (c) .NET Foundation and Contributors

All rights reserved.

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

const BRIDGE_PROJECT = 'bridge/PwshCommander.Bridge/PwshCommander.Bridge.csproj'
const SFTP_PROJECT = 'plugins/Sftp/PwshCommander.Sftp/PwshCommander.Sftp.csproj'

/** The NuGet packages whose assemblies ship, each with the project that references it. */
const NUGET: { name: string; project: string; what: string; license: string; text: string; repository: string; deps: string[] }[] = [
  {
    name: 'SharpCompress',
    project: BRIDGE_PROJECT,
    what: 'SharpCompress.dll: 7z, RAR, bzip2, xz and zstd archives',
    license: 'MIT',
    text: SHARPCOMPRESS_LICENSE,
    repository: 'https://github.com/adamhathcock/sharpcompress',
    deps: [],
  },
  {
    name: 'SSH.NET',
    project: SFTP_PROJECT,
    what: 'Renci.SshNet.dll: the SFTP: drive',
    license: 'MIT',
    text: SSHNET_LICENSE,
    repository: 'https://github.com/sshnet/SSH.NET',
    deps: ['BouncyCastle.Cryptography', 'Microsoft.Extensions.Logging.Abstractions'],
  },
  {
    name: 'BouncyCastle.Cryptography',
    project: SFTP_PROJECT,
    what: 'used by SSH.NET',
    license: 'MIT',
    text: BOUNCYCASTLE_LICENSE,
    repository: 'https://github.com/bcgit/bc-csharp',
    deps: [],
  },
  {
    name: 'Microsoft.Extensions.Logging.Abstractions',
    project: SFTP_PROJECT,
    what: 'used by SSH.NET',
    license: 'MIT',
    text: DOTNET_LICENSE,
    repository: 'https://github.com/dotnet/runtime',
    deps: ['Microsoft.Extensions.DependencyInjection.Abstractions'],
  },
  {
    name: 'Microsoft.Extensions.DependencyInjection.Abstractions',
    project: SFTP_PROJECT,
    what: 'used by SSH.NET',
    license: 'MIT',
    text: DOTNET_LICENSE,
    repository: 'https://github.com/dotnet/runtime',
    deps: [],
  },
]

/** The version of a NuGet package that ships, from the project that references it. */
function nugetVersion(root: string, name: string): string {
  const { project } = NUGET.find((p) => p.name === name)!
  const m = new RegExp(`Include="${name.replaceAll('.', '\\.')}" Version="([^"]+)"`).exec(readFileSync(join(root, project), 'utf8'))
  if (!m) throw new Error(`notices: no ${name} in ${project}`)
  return m[1]
}

/** The NuGet packages whose assemblies ship with the bridge and the plugins, for the SBOM. */
export function nugetComponents(root: string): SbomComponent[] {
  return NUGET.map((p) => {
    const version = nugetVersion(root, p.name)
    return {
      ref: `nuget:${p.name}@${version}`,
      name: p.name,
      version,
      license: p.license,
      purl: `pkg:nuget/${p.name}@${version}`,
      repository: p.repository,
      type: 'library',
      deps: p.deps.map((d) => `nuget:${d}@${nugetVersion(root, d)}`),
    }
  })
}

/** The notices text (LF line ends). Crates sharing a license text get it once. */
export function buildNotices(root: string): string {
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
  for (const p of NUGET) parts.push(section(`${p.name} ${nugetVersion(root, p.name)} (${p.what})`, p.license, p.text))
  parts.push(section(`Lobe Icons ${LOBE_ICONS_VERSION} (OpenAI and Azure AI Foundry marks in the agent pane)`, 'MIT', LOBE_ICONS_LICENSE))
  parts.push(section(`Simple Icons ${SIMPLE_ICONS_VERSION} (Claude and Ollama marks in the agent pane)`, 'CC0-1.0', SIMPLE_ICONS_NOTE))

  for (const p of shippedPackages(root, BUNDLED)) {
    const body = p.texts.length
      ? p.texts.join(`\n\n`)
      : `The package ships no license file. Its package.json states the ${p.license} license${p.author ? `, author ${p.author}` : ''}.`
    parts.push(section(`${p.name} ${p.version}`, p.license, body))
  }

  // Rust crates: each distinct license text once, with every crate that ships it.
  const { crates } = shippedCrates(root)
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
  for (const n of NATIVE_SOURCES) {
    const c = crates.find((x) => x.name === n.crate)
    if (!c) continue
    const texts = n.texts.map((f) => clean(readFileSync(join(c.dir, f), 'utf8')))
    parts.push(section(`${n.title} (C library, built in with ${c.name} ${c.version})`, n.license, texts.join('\n\n')))
  }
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

/** ConPTY's version, from the folder tauri.conf.json bundles (node-pty's third_party/conpty/<version>/…). */
function conptyVersion(root: string): string {
  const conf = readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')
  const m = /third_party\/conpty\/([^/]+)\//.exec(conf)
  if (!m) throw new Error('notices: no ConPTY folder in src-tauri/tauri.conf.json')
  return m[1]
}

/** What ships, for the SBOM: the same parts as the notices, with their dependencies. */
export function sbomInput(root: string, version: string): SbomInput {
  const conpty: SbomComponent = {
    ref: 'conpty',
    name: 'Microsoft.Windows.Console.ConPTY',
    version: conptyVersion(root),
    license: 'MIT',
    purl: `pkg:nuget/Microsoft.Windows.Console.ConPTY@${conptyVersion(root)}`,
    repository: 'https://github.com/microsoft/terminal',
    type: 'library',
    deps: [],
  }
  const font: SbomComponent = {
    ref: 'font:stack-sans-text',
    name: 'Stack Sans Text',
    version: 'unspecified',
    license: 'OFL-1.1',
    type: 'file',
    deps: [],
  }
  const icons: SbomComponent[] = [
    {
      ref: `icons:lobe-icons@${LOBE_ICONS_VERSION}`,
      name: '@lobehub/icons-static-svg',
      version: LOBE_ICONS_VERSION,
      license: 'MIT',
      purl: npmPurl('@lobehub/icons-static-svg', LOBE_ICONS_VERSION),
      repository: 'https://github.com/lobehub/lobe-icons',
      type: 'file',
      deps: [],
    },
    {
      ref: `icons:simple-icons@${SIMPLE_ICONS_VERSION}`,
      name: 'simple-icons',
      version: SIMPLE_ICONS_VERSION,
      license: 'CC0-1.0',
      purl: npmPurl('simple-icons', SIMPLE_ICONS_VERSION),
      repository: 'https://github.com/simple-icons/simple-icons',
      type: 'file',
      deps: [],
    },
  ]
  const npm = shippedPackages(root, BUNDLED).map(
    (p): SbomComponent => ({
      ref: `npm:${p.name}@${p.version}`,
      name: p.name,
      version: p.version,
      license: p.license,
      purl: npmPurl(p.name, p.version),
      type: 'library',
      deps: p.deps.map((d) => `npm:${d}`),
    }),
  )
  const { crates, direct } = shippedCrates(root)
  const rust = crates.map(
    (c): SbomComponent => ({
      ref: `cargo:${c.name}@${c.version}`,
      name: c.name,
      version: c.version,
      license: c.license,
      purl: cargoPurl(c.name, c.version),
      repository: c.repository || undefined,
      type: 'library',
      deps: c.deps.map((d) => `cargo:${d}`),
    }),
  )
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { license: string }
  const nuget = nugetComponents(root)
  return {
    app: {
      name: 'pwshCommander',
      version,
      license: pkg.license,
      supplier: 'zemires GmbH',
      url: 'https://zemires.io',
      repository: 'https://github.com/zemires/zemires-pwshCommander',
    },
    appDeps: [
      ...BUNDLED.map((n) => `npm:${rootKey(root, n)}`),
      ...direct.map((d) => `cargo:${d}`),
      conpty.ref,
      ...nuget.map((c) => c.ref),
      font.ref,
      ...icons.map((c) => c.ref),
    ],
    components: [...npm, ...rust, conpty, ...nuget, font, ...icons],
  }
}

/** `--name value` from the command line. */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const file = join(root, NOTICES_FILE)
  const sbomDir = arg('--sbom')
  if (sbomDir) {
    const version = arg('--version') ?? (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
    const epoch = Number(process.env.SOURCE_DATE_EPOCH)
    const time = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : new Date()
    const opts = { timestamp: time.toISOString().replace(/\.\d{3}Z$/, 'Z'), uuid: randomUUID() }
    const input = sbomInput(root, version)
    mkdirSync(sbomDir, { recursive: true })
    const spdx = join(sbomDir, `pwshCommander-${version}.spdx.json`)
    const cdx = join(sbomDir, `pwshCommander-${version}.cdx.json`)
    writeFileSync(spdx, `${JSON.stringify(spdxDocument(input, opts), null, 2)}\n`)
    writeFileSync(cdx, `${JSON.stringify(cycloneDxBom(input, opts), null, 2)}\n`)
    console.log(`Wrote ${spdx} and ${cdx} (${input.components.length} components)`)
    process.exit(0)
  }
  const text = buildNotices(root)
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : ''
    if (current !== text) {
      console.error(`${NOTICES_FILE} is out of date: run pnpm notices`)
      process.exit(1)
    }
  } else {
    writeFileSync(file, text)
    console.log(`Wrote ${NOTICES_FILE}`)
  }
}

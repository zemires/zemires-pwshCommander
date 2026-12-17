// Third-party notices: `node scripts/notices.ts` writes resources/THIRD_PARTY_NOTICES.txt (shipped as an extra
// resource, opened from the About dialog) from the license files of every package the app ships, plus the
// parts that are not npm packages. `--check` only compares. src/main/notices.test.ts keeps the committed file
// current and makes every new devDependency say whether it is bundled into the app.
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
  // Tauri prototype (docs/design/plans/2026-12-16-tauri-prototype.md): not in the Electron app. The
  // Tauri build would need its own notices (npm and crates) if it ever ships.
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

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const file = join(root, NOTICES_FILE)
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

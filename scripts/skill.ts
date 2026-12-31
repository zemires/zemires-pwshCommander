// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent skill for writing plugins: `node scripts/skill.ts` (pnpm skill, part of pnpm bridge) builds
// resources/skills/pwshcommander-plugins from the hand-written files in skills/pwshcommander-plugins, docs/plugins.md
// (split into references) and docs/plugin-sample. tests/skill.test.ts checks the result.
// Design: docs/design/specs/2026-12-31-plugin-skill-design.md.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export const SKILL_NAME = 'pwshcommander-plugins'

/** The reference files and their titles. */
const REFERENCES: Record<string, string> = {
  'getting-started.md': 'Getting started: plugin folder, loading, checking, sharing',
  'keys-and-commands.md': 'Keys, commands, menus, toolbar, selection variables, hotlist',
  'cmdlets.md': 'All cmdlets',
  'files-and-system.md': 'Cmdlets for files and the system',
  'media.md': 'Cmdlets for images, video and audio',
  'drives.md': 'Drives',
  'dialogs-and-lists.md': 'Dialogs, lists, terminal tabs and the viewer',
  'columns-and-colours.md': 'Columns, decorations and file colours',
  'describers-and-agent.md': 'Describers and agent instructions',
  'content-stores.md': 'Content stores',
}

/**
 * Where each section of docs/plugins.md goes: its heading (without the #) → the reference file, or null when it is
 * left out. A heading that is not listed goes with its parent; every ## heading and every "Shipped: …" must be listed.
 */
export const SECTIONS: Record<string, string | null> = {
  'Quick start': 'getting-started.md',
  'The plugin folder': 'getting-started.md',
  'How a plugin is loaded': 'getting-started.md',
  'API reference (ApiVersion 1)': 'getting-started.md',
  'Checking a plugin: `Test-PcPlugin`': 'getting-started.md',
  'What is private': 'getting-started.md',
  'Sample: the Hashes plugin': 'getting-started.md',
  'Problems and troubleshooting': 'getting-started.md',
  Security: 'getting-started.md',
  'Writing plugins with an AI agent': 'getting-started.md',
  'Sharing a plugin': 'getting-started.md',
  'ApiVersion 1': 'getting-started.md',
  'Keys, commands, menu and toolbar': 'keys-and-commands.md',
  'Selection variables': 'keys-and-commands.md',
  'Hotlist entries: `Add-PcHotlistItem`': 'keys-and-commands.md',
  Cmdlets: 'cmdlets.md',
  'Disk usage: `Get-PcFolderUsage` (API 1.6)': 'files-and-system.md',
  'Processes: `Get-PcProcess` (API 1.3)': 'files-and-system.md',
  'Services: `Get-PcService` (API 1.8)': 'files-and-system.md',
  'Network ports: `Get-PcPort` (API 1.21)': 'files-and-system.md',
  'Multi-rename: `Rename-PcItems` (API 1.5)': 'files-and-system.md',
  'Folders: `Compare-PcFolder`, `Sync-PcFolder`, `Get-PcFileHash` (API 1.5)': 'files-and-system.md',
  'Git: `Get-PcGitRoot`, `Get-PcGitStatus` (API 1.7)': 'files-and-system.md',
  'Cloud files: `Get-PcCloudRoot`, `Get-PcCloudState`, `Set-PcCloudState` (API 1.6)': 'files-and-system.md',
  'Images: `Convert-PcImage` (API 1.9)': 'media.md',
  'Image metadata: `Edit-PcImageMetadata` (API 1.16)': 'media.md',
  'Video and audio: `Invoke-PcFfmpeg` (API 1.10)': 'media.md',
  'Drives: `Register-PcDrive`': 'drives.md',
  'Sample: the Bookmarks drive': 'drives.md',
  'Dialogs: `Show-PcDialog`': 'dialogs-and-lists.md',
  'List actions: `Show-PcList -Actions`': 'dialogs-and-lists.md',
  'Terminal tabs: `New-PcSession`': 'dialogs-and-lists.md',
  'Viewer: `Show-PcViewer` (API 1.7)': 'dialogs-and-lists.md',
  'Sample: the Renamer dialog': 'dialogs-and-lists.md',
  'Sample: the Duplicates list': 'dialogs-and-lists.md',
  'Sample: the LogTail tab': 'dialogs-and-lists.md',
  'Columns: `Register-PcColumn`': 'columns-and-colours.md',
  'Decorations: `Register-PcFolderInfo`, `Register-PcColor`, `-Tag` (API 1.7)': 'columns-and-colours.md',
  'File colours: `Set-PcColor` (API 1.7)': 'columns-and-colours.md',
  'Sample: the GitStatus column': 'columns-and-colours.md',
  'Describers: `Register-PcDescriber` and `describers\\*.md` (API 1.4)': 'describers-and-agent.md',
  'Agent instructions: `agent.md` (API 1.15)': 'describers-and-agent.md',
  'Content stores (API 1.2): `IPcContentStore`': 'content-stores.md',
  // Finished plugins, not the API.
  'Shipped: Azure': null,
  'Shipped: S3': null,
  'Shipped: SFTP': null,
  'Shipped: Ports': null,
  'Shipped: ShellExtensions': null,
  'Shipped: Containers': null,
  'Shipped: Processes': null,
  'Shipped: Services': null,
  'Shipped: CloudDrives': null,
  'Shipped: MultiRename': null,
  'Shipped: Git': null,
  'Shipped: DiskUsage': null,
  'Shipped: DirSync': null,
  'Shipped: Checksums': null,
  'Shipped: Repository': null,
  'Shipped: Media': null,
  'Shipped: OhMyPosh': null,
}

/** GitHub's anchor of a heading. */
const slug = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .replaceAll(' ', '-')

const lf = (text: string): string => text.replace(/\r\n?/g, '\n')

/** Splits docs/plugins.md into the reference files; its title, introduction and contents list are dropped. */
export function splitReference(markdown: string, sections: Record<string, string | null> = SECTIONS): Map<string, string> {
  const blocks: { file: string | null; code: boolean; text: string }[] = []
  /** Anchor → the file its heading went to. */
  const anchors = new Map<string, string | null>()
  const seen = new Set<string>()
  /** The file of the current section at each heading level. */
  const files: (string | null)[] = [null, null, null, null, null, null, null]
  let file: string | null = null
  let fence = ''
  for (const line of lf(markdown).split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    const opens = !fence && !!mark
    const code = !!fence || opens
    if (opens) fence = mark!
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = ''
    const heading = code ? null : /^(#{2,4}) (.+)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const title = heading[2].trim()
      if (Object.hasOwn(sections, title)) {
        file = sections[title]
        seen.add(title)
      } else {
        if (level === 2 || title.startsWith('Shipped:')) throw new Error(`docs/plugins.md: the section "${title}" has no place in SECTIONS (scripts/skill.ts)`)
        file = files[level - 1]
      }
      files.fill(file, level)
      if (anchors.has(slug(title))) throw new Error(`docs/plugins.md: two sections are called "${title}"`)
      anchors.set(slug(title), file)
    }
    const last = blocks.at(-1)
    if (last && last.file === file && last.code === code) last.text += `${line}\n`
    else blocks.push({ file, code, text: `${line}\n` })
  }
  const stale = Object.keys(sections).filter((t) => !seen.has(t))
  if (stale.length) throw new Error(`docs/plugins.md has no section "${stale[0]}": update SECTIONS (scripts/skill.ts)`)

  const link = (from: string, text: string, target: string): string => {
    if (/^https?:/.test(target)) return `[${text}](${target})`
    if (target.startsWith('plugin-sample/')) return `[${text}](../assets/samples/${target.slice('plugin-sample/'.length)})`
    if (!target.startsWith('#')) throw new Error(`docs/plugins.md: the link ${target} does not work in the skill`)
    const to = anchors.get(target.slice(1))
    if (to === undefined) throw new Error(`docs/plugins.md: the link ${target} leads nowhere`)
    if (to === null) return text
    return `[${text}](${to === from ? '' : to}${target})`
  }
  const out = new Map<string, string>()
  for (const b of blocks) {
    if (!b.file) continue
    // A link (its text may hold code), else a code span, which stays as it is.
    const text = b.code
      ? b.text
      : b.text
          .split('\n\n')
          .map((p) =>
            p.replace(/\[((?:`[^`]*`|[^\]`])*)\]\(([^)\s]+)\)|(`+)[\s\S]*?\3/g, (all: string, t: string | undefined, target: string) =>
              target ? link(b.file!, t ?? '', target) : all,
            ),
          )
          .join('\n\n')
    out.set(b.file, (out.get(b.file) ?? '') + text)
  }
  return new Map([...out].map(([f, text]) => [f, `# ${REFERENCES[f] ?? f}\n\n${text.trim()}\n`]))
}

export interface SkillManifest {
  /** Changes when any file does; not with the app's version. */
  digest: string
  /** Path (with /) → SHA-256. */
  files: Record<string, string>
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

export function manifestOf(files: Map<string, Buffer>): SkillManifest {
  const hashes = [...files].map(([path, data]) => [path, sha256(data)] as const).sort(([a], [b]) => (a < b ? -1 : 1))
  return { digest: sha256(hashes.map(([path, hash]) => `${path}\t${hash}\n`).join('')), files: Object.fromEntries(hashes) }
}

/** Every file of a folder of text files, with LF line ends, by its path with /. */
function textFiles(folder: string): [string, Buffer][] {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .map((f) => [relative(folder, f).replaceAll('\\', '/'), Buffer.from(lf(readFileSync(f, 'utf8')))])
}

/** The skill's files by path, skill.json included. */
export function buildSkill(root: string): Map<string, Buffer> {
  const files = new Map(textFiles(join(root, 'skills', SKILL_NAME)))
  for (const [f, text] of splitReference(readFileSync(join(root, 'docs/plugins.md'), 'utf8'))) files.set(`references/${f}`, Buffer.from(text))
  for (const [f, data] of textFiles(join(root, 'docs/plugin-sample'))) files.set(`assets/samples/${f}`, data)
  files.set('skill.json', Buffer.from(`${JSON.stringify(manifestOf(files), null, 2)}\n`))
  return files
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const out = join(root, 'resources/skills', SKILL_NAME)
  const files = buildSkill(root)
  rmSync(out, { recursive: true, force: true })
  for (const [f, data] of files) {
    mkdirSync(dirname(join(out, f)), { recursive: true })
    writeFileSync(join(out, f), data)
  }
  console.log(`${relative(root, out)}: ${files.size} files`)
}

// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The installer's licence page (#59): `node scripts/installer-licence.ts` writes out/installer-licence.txt from
// COMMERCIAL.md (the summary) and LICENSE (PolyForm Noncommercial), as plain text, since NSIS cannot show
// Markdown. tauri.conf.json's beforeBuildCommand runs it and `bundle.licenseFile` points at the file, so every
// `tauri build` shows the current terms. Tauri adds the UTF-8 BOM NSIS needs; passive and silent installs (the
// updater) skip the page. tests/installerLicence.test.ts checks the text.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const INSTALLER_LICENCE_FILE = 'out/installer-licence.txt'

/** The first line of the page. */
export const HEADLINE = 'Free for personal use. Use at work requires a business licence (30-day evaluation).'

/** COMMERCIAL.md's sections shown after its introduction; the rest (buying, contributions) is not about the terms. */
export const SUMMARY_SECTIONS = ['Do I need a business licence?', 'Prices', 'Evaluation']

/** Inline Markdown to plain text: emphasis marks go, code is quoted, links keep their text (and a web address). */
function inline(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/`([^`]+)`/g, '"$1"')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => inline(c))
}

/** One pass: each comment removed; an unclosed `<!--` drops the rest. */
function stripOnce(text: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const open = text.indexOf('<!--', at)
    if (open < 0) return out + text.slice(at)
    out += text.slice(at, open)
    const close = text.indexOf('-->', open + 4)
    if (close < 0) return out
    at = close + 3
  }
}

/**
 * The text without HTML comments. Passes repeat until no `<!--` is left, since removing one comment can join the
 * text around it into another (`<!<!-- x -->-- y -->`); each pass shortens the text, so this ends.
 */
export function stripComments(text: string): string {
  let out = text
  while (out.includes('<!--')) out = stripOnce(out)
  return out
}

/**
 * Markdown as the plain text of a licence page: one line per paragraph (the page wraps them), headings on a line
 * of their own, table rows as "first: rest · rest" (the header row too, without the dash), HTML comments dropped.
 */
export function markdownToText(md: string): string {
  const lines = stripComments(md.replace(/\r\n?/g, '\n')).split('\n')
  const out: string[] = []
  let para: string[] = []
  let tableRow = 0
  const flush = (): void => {
    if (para.length) out.push(inline(para.join(' ')), '')
    para = []
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (/^\s*\|/.test(line)) {
      flush()
      if (/^\s*\|[\s|:-]+\|\s*$/.test(line)) continue
      const [first, ...rest] = cells(line)
      out.push(`${tableRow++ ? '- ' : ''}${first}${rest.length ? `: ${rest.join(' · ')}` : ''}`)
      continue
    }
    if (tableRow) {
      out.push('')
      tableRow = 0
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      const title = inline(heading[2])
      out.push(heading[1].length === 1 ? title.toUpperCase() : title, '')
    } else if (/^\s*[-*]\s+/.test(line)) {
      flush()
      out.push(`- ${inline(line.replace(/^\s*[-*]\s+/, ''))}`)
    } else if (!line.trim()) {
      flush()
      if (out.length && out[out.length - 1] !== '') out.push('')
    } else {
      para.push(line.replace(/^\s*>\s?/, ''))
    }
  }
  flush()
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** COMMERCIAL.md's introduction (up to its first `##`) and the sections named, in their order there. */
export function summaryOf(md: string, sections: string[]): string {
  const parts = md.replace(/\r\n?/g, '\n').split(/^(?=## )/m)
  const kept = [parts[0]]
  for (const name of sections) {
    const part = parts.find((p) => p.startsWith(`## ${name}\n`))
    if (!part) throw new Error(`installer-licence: COMMERCIAL.md has no section "## ${name}"`)
    kept.push(part)
  }
  return kept.join('\n')
}

/** The page's text (LF line ends). */
export function buildInstallerLicence(root: string): string {
  const commercial = readFileSync(join(root, 'COMMERCIAL.md'), 'utf8')
  const licence = readFileSync(join(root, 'LICENSE'), 'utf8')
  return [HEADLINE, markdownToText(summaryOf(commercial, SUMMARY_SECTIONS)), markdownToText(licence)].join('\n\n') + '\n'
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const file = join(root, INSTALLER_LICENCE_FILE)
  mkdirSync(dirname(file), { recursive: true })
  // CRLF: the page's rich edit control breaks lines on CR.
  writeFileSync(file, buildInstallerLicence(root).replace(/\n/g, '\r\n'))
  console.log(`Wrote ${INSTALLER_LICENCE_FILE}`)
}

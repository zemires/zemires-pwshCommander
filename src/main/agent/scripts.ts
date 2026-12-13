// The agent's script library: scripts worth reusing, saved as <dir>\<name>.ps1 and listed in <dir>\scripts.md
// (name, description, full path). The system prompt carries scripts.md, so a later chat runs a saved script by
// its full path instead of writing it again. No Electron imports, so it is unit-tested.

import { existsSync, readFileSync } from 'node:fs'
import { win32 } from 'node:path'
import { validScriptName } from '../../shared/agent'
import { writeFileAtomic } from '../configFiles'

export { validScriptName }

/** The configured folder, else `scripts` next to config.json. */
export function scriptsDir(configured: string, appDir: string): string {
  return configured.trim() || win32.join(appDir, 'scripts')
}

const HEADER = '# pwshCommander scripts\n<!-- Saved by the agent. Edit descriptions freely; one "## Name" section per script. -->\n'

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export class ScriptLibrary {
  constructor(readonly dir: string) {}

  get indexPath(): string {
    return win32.join(this.dir, 'scripts.md')
  }

  pathOf(name: string): string {
    return win32.join(this.dir, `${name}.ps1`)
  }

  exists(name: string): boolean {
    return validScriptName(name) && existsSync(this.pathOf(name))
  }

  /** The script's text (without the BOM), or undefined. */
  read(name: string): string | undefined {
    if (!this.exists(name)) return undefined
    return readFileSync(this.pathOf(name), 'utf8').replace(/^﻿/, '')
  }

  /** Writes the script (UTF-8 with BOM, CRLF, so Windows PowerShell reads it too) and its scripts.md entry. */
  save(s: { name: string; description: string; script: string }): string {
    if (!validScriptName(s.name)) throw new Error(`Not a valid script name: "${s.name}" (use Verb-Noun: letters, digits, - and _)`)
    if (!s.script.trim()) throw new Error('The script is empty')
    const path = this.pathOf(s.name)
    const body = s.script.replace(/\r\n?/g, '\n').replace(/\n*$/, '\n').replace(/\n/g, '\r\n')
    writeFileAtomic(path, `﻿${body}`)
    this.upsert(s.name, s.description, path)
    return path
  }

  private upsert(name: string, description: string, path: string): void {
    const date = new Date().toISOString().slice(0, 10)
    const desc = description.replace(/\r\n?/g, '\n').trim() || '(no description)'
    const section = `## ${name}\n${desc}\nPath: \`${path}\` · saved ${date}\n`
    let md = existsSync(this.indexPath) ? readFileSync(this.indexPath, 'utf8').replace(/\r\n?/g, '\n') : HEADER
    const re = new RegExp(`^## ${escapeRe(name)}[ \\t]*\\n[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'im')
    if (re.test(md)) md = md.replace(re, `${section}\n`)
    else md = `${md.replace(/\n*$/, '\n')}\n${section}`
    writeFileAtomic(this.indexPath, md.replace(/\n+$/, '\n'))
  }

  /** scripts.md for the system prompt ('' when none), cut at max characters with a note. */
  index(max = 20_000): string {
    if (!existsSync(this.indexPath)) return ''
    const text = readFileSync(this.indexPath, 'utf8').replace(/\r\n?/g, '\n')
    if (text.length <= max) return text
    return `${text.slice(0, max)}\n\n… scripts.md is longer: read the rest with read_file at ${this.indexPath}`
  }
}

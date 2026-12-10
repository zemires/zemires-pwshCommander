// Creating the user's keys.ps1 from the shipped default, carrying over the key and command settings that
// config.json held before keys.ps1 existed.

interface LegacyCommand {
  name?: unknown
  title?: unknown
  script?: unknown
  kind?: unknown
  terminal?: unknown
}

const quote = (s: string): string => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`

/** The chord of a `Set-PcKey <chord> ...` line, as written ('Ctrl+\' quotes removed). */
function lineChord(line: string): string | null {
  const m = /^\s*Set-PcKey\s+('([^']*)'|(\S+))/i.exec(line)
  return m ? (m[2] ?? m[3]) : null
}

/**
 * The user's keys.ps1: the default text, adjusted by legacy config.json `keys` (chord → action,
 * "cmd:<name>" for commands, "" to unbind) and `commands`.
 */
export function buildUserKeys(defaultText: string, legacy: { keys?: unknown; commands?: unknown }): string {
  const keys = legacy.keys && typeof legacy.keys === 'object' ? (legacy.keys as Record<string, unknown>) : {}
  const commands = Array.isArray(legacy.commands) ? (legacy.commands as LegacyCommand[]) : []
  const changed = new Set(Object.keys(keys).map((k) => k.toLowerCase()))
  const out = changed.size
    ? defaultText
        .split(/\r?\n/)
        .filter((l) => {
          const c = lineChord(l)
          return !c || !changed.has(c.toLowerCase())
        })
        .join('\n')
    : defaultText

  const extra: string[] = []
  for (const c of commands) {
    if (typeof c.name !== 'string' || typeof c.script !== 'string') continue
    // The shipped file already defines zip; a legacy copy of it would be a duplicate.
    if (c.name === 'zip' && /^\s*Add-PcCommand\s+zip\b/im.test(out)) continue
    let line = `Add-PcCommand ${quote(c.name)}`
    if (typeof c.title === 'string' && c.title) line += ` -Title ${quote(c.title)}`
    if (c.kind === 'silent') line += ' -Silent'
    if (c.terminal === true) line += ' -Terminal'
    extra.push(`${line} {\n    ${c.script}\n}`)
  }
  for (const [chord, action] of Object.entries(keys)) {
    if (typeof action !== 'string' || !action) continue // "" = unbound: its default line is gone
    const name = action.startsWith('cmd:') ? action.slice(4) : action
    extra.push(`Set-PcKey ${quote(chord)} ${quote(name)}`)
  }
  if (!extra.length) return out
  return `${out.replace(/\s*$/, '')}\n\n# ---------------------------------------------------------------- from config.json\n${extra.join('\n')}\n`
}

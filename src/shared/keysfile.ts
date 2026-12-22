// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The user's keys.ps1: an overlay that loads after the app's default keys.ps1. Creating it (a template, plus
// the key and command settings config.json held before keys.ps1 existed) and recognizing the full copies of
// the default that earlier versions created.

interface LegacyCommand {
  name?: unknown
  title?: unknown
  script?: unknown
  kind?: unknown
  terminal?: unknown
}

const quote = (s: string): string => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`

/** The text of a new user keys.ps1. */
export const USER_KEYS_TEMPLATE = `# pwshCommander: your key mappings and item context menu.
#
# The app's default keys.ps1 loads first ("View default key mappings" in the command palette shows it);
# this file loads after it and holds only your changes. Updates of the app bring new defaults; this file
# is never overwritten. Run "Reload key mappings" (Ctrl+Shift+P) after editing.
#
#   Set-PcKey <chord> <action | command | { PowerShell }>   binds a key; replaces a default binding
#        -Title 'Shown in the F-key bar'  -Silent (not typed)  -Terminal (focus the terminal while it runs)
#   Set-PcKey <chord> -Prompt 'text' [-Edit]                  asks the agent: it sees the selection and panels;
#        -Edit puts the text in the agent's input to finish instead of sending it
#   Remove-PcKey <chord>[, <chord>...]                        unbinds a key
#   Add-PcCommand <name> { PowerShell }                       named command; replaces one of the same name
#   Add-PcPrompt <name> 'text' [-Edit] [-Title 'In the palette']   named agent prompt
#   Remove-PcCommand <name>                                   removes a command or a prompt
#   Add-PcMenuItem 'Title' <action | { PowerShell } | -Prompt 'text' [-Edit]> [-Extension zip,7z] [-File] [-Directory]
#        replaces the menu entry with that title in place, else adds it at the end;
#        -Before 'Title' / -After 'Title' place it (or moves it) next to another entry;
#        -Menu 'Submenu' puts it in a submenu of that title (Submenu ▸), shown where its first entry is
#   Add-PcMenuItem -Separator [-Before 'Title' | -After 'Title'] [-Menu 'Submenu']
#   Remove-PcMenuItem 'Title' [-Menu 'Submenu']   (-Menu alone removes the whole submenu)
#   Add-PcToolbarItem 'Title' <action | { PowerShell } | -Prompt 'text' [-Edit]> [-Icon name] [-Tooltip 'text']
#        a button in the title bar's toolbar; -Before / -After 'Title' and replacing work as for the menu;
#        icon names are listed in the default keys.ps1
#   Add-PcToolbarItem -Separator [-Before 'Title' | -After 'Title']
#   Remove-PcToolbarItem 'Title'
#   Clear-PcKeys [-Keys] [-Commands] [-Menu] [-Toolbar]       drops the defaults (all, or that part)
#
# PowerShell bindings see the selection variables: $sel (items), $selPaths, $cur (cursor item),
# $other / $otherPaths (other panel), $target (other panel's folder), $source (this panel's folder).
# Functions you define in this file can be called from them.
#
# Examples:
#   Set-PcKey F2 { Get-FileHash $selPaths | Format-Table -AutoSize } -Title 'Hash'
#   Remove-PcKey Ctrl+U
#   Add-PcMenuItem 'Open in VS Code' -After 'Edit' { code $selPaths }
#   Remove-PcMenuItem 'Pack…'
#   Add-PcToolbarItem 'Hash' -Icon check -After 'Find' { Get-FileHash $selPaths | Format-Table -AutoSize }
#   Remove-PcToolbarItem 'Hotlist'
#   Set-PcKey Ctrl+Alt+S -Prompt 'Summarize what the selected files contain.' -Title 'Summarize'
#   Add-PcMenuItem 'Rename with the agent…' -Prompt 'Rename the selected files: ' -Edit -File
#   Add-PcPrompt Explain-Folder 'What is in this folder, and what is it for?' -Title 'Explain this folder'
`

/** Whether a keys.ps1 is a full copy of the default, as versions before the overlay created it (by its header). */
export function isOldFullCopy(text: string): boolean {
  return /copied from the app's default on first start/i.test(text)
}

/**
 * A new user keys.ps1: the template, plus legacy config.json `keys` (chord → action, "cmd:<name>" for
 * commands, "" to unbind) and `commands`.
 */
export function buildUserKeys(legacy: { keys?: unknown; commands?: unknown }): string {
  const keys = legacy.keys && typeof legacy.keys === 'object' ? (legacy.keys as Record<string, unknown>) : {}
  const commands = Array.isArray(legacy.commands) ? (legacy.commands as LegacyCommand[]) : []
  const extra: string[] = []
  for (const c of commands) {
    if (typeof c.name !== 'string' || typeof c.script !== 'string') continue
    // The default keys.ps1 already defines zip; a legacy copy of it would replace it with an old one.
    if (c.name === 'zip') continue
    let line = `Add-PcCommand ${quote(c.name)}`
    if (typeof c.title === 'string' && c.title) line += ` -Title ${quote(c.title)}`
    if (c.kind === 'silent') line += ' -Silent'
    if (c.terminal === true) line += ' -Terminal'
    extra.push(`${line} {\n    ${c.script}\n}`)
  }
  for (const [chord, action] of Object.entries(keys)) {
    if (typeof action !== 'string') continue
    if (!action) {
      extra.push(`Remove-PcKey ${quote(chord)}`)
      continue
    }
    const name = action.startsWith('cmd:') ? action.slice(4) : action
    extra.push(`Set-PcKey ${quote(chord)} ${quote(name)}`)
  }
  if (!extra.length) return USER_KEYS_TEMPLATE
  return `${USER_KEYS_TEMPLATE}\n# ---------------------------------------------------------------- from config.json\n${extra.join('\n')}\n`
}

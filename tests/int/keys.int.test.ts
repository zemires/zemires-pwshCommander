// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): keys.ps1: the DSL, loading, errors, scopes, colours and the default file.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_IN_TERMINAL, defaultKeymap, keymapFromDef } from '../../src/renderer/src/lib/keys'
import { q } from '../../src/renderer/src/lib/ps'
import { ARCHIVE_EXTENSIONS } from '../../src/shared/archives'
import { toolbarIconError } from '../../src/renderer/src/lib/toolbar'
import { bridgeDir, waitFor } from './helpers'
import { dir, s, startupKeys, useBridgeSession } from './bridgeSession'
import type { PcKeysDef } from '../../src/shared/protocol'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  describe('keys.ps1', () => {
    const loadKeys = async (path: string): Promise<PcKeysDef> => {
      const ev = waitFor(s, 'keys')
      await s.request('run', { kind: 'silent', script: `$global:__pcKeysPath = ${q(path)}; . $__pcLoadKeys` })
      return (await ev).def
    }

    it('loads the shipped default at startup: the keymap equals the built-in one', () => {
      expect(startupKeys).not.toBeNull()
      const def = startupKeys!
      expect(def.errors).toEqual([])
      expect(def.defaultPath).toBe(resolve(bridgeDir, '..', 'keys.ps1'))
      const km = keymapFromDef(def.keys)
      expect(km.errors).toEqual([])
      expect(Object.fromEntries(km.map)).toEqual(Object.fromEntries(defaultKeymap()))
      expect([...km.inTerminal].sort()).toEqual([...DEFAULT_IN_TERMINAL].sort())
      // The folder commands (Ctrl+T, Ctrl+E) come from the shipped ShellExtensions plugin, not the default keys.
      expect(def.commands.map((c) => c.name)).toEqual(['zip', 'color-items', 'install-skill'])
      expect(def.menu.map((m) => m.title)).not.toContain('Open in new terminal')
      const extract = def.menu.find((m) => m.title === 'Extract here')
      expect(extract).toMatchObject({ target: 'file', ext: ARCHIVE_EXTENSIONS.filter((e) => e.lastIndexOf('.') === 0).map((e) => e.slice(1)).sort() })
      expect(extract?.script).toContain('Expand-PcArchive')
      expect(def.menu.find((m) => m.title === 'Calculate size')).toMatchObject({ target: 'dir', action: 'toggleSelectSize' })
      const titles = def.menu.map((m) => m.title)
      expect(titles.slice(titles.indexOf('Rename'), titles.indexOf('Delete') + 1)).toEqual(['Rename', 'New folder…', 'Delete'])
      expect(def.menu.find((m) => m.title === 'New folder…')).toMatchObject({ action: 'mkdir' })
      const bar = def.toolbar ?? []
      expect(bar.slice(0, 2)).toMatchObject([
        { title: 'Back', action: 'back' },
        { title: 'Forward', action: 'forward' },
      ])
      for (const a of ['find', 'pack', 'unpack']) expect(bar.some((t) => t.action === a)).toBe(true)
      for (const t of bar) if (!t.separator) expect(toolbarIconError(t)).toBeNull()
    })

    it('adds, places, replaces and removes toolbar items', async () => {
      const file = join(dir, 'keys-toolbar.ps1')
      writeFileSync(
        file,
        [
          "Add-PcToolbarItem 'Hash' -Icon check -Tooltip 'SHA-256' -After 'Find' { Get-FileHash $selPaths }",
          "Add-PcToolbarItem 'Ask' -Prompt 'What is this?' -Edit",
          "Add-PcToolbarItem 'Back' forward",
          "Remove-PcToolbarItem 'Hotlist', 'Nope'",
          "Add-PcToolbarItem -Separator -Before 'Ask'",
          "Add-PcToolbarItem 'Lost' -Before 'Nope' copy",
          "Add-PcToolbarItem 'Empty'",
        ].join('\n'),
      )
      const def = await loadKeys(file)
      expect(def.errors).toEqual([
        "keys.ps1: Remove-PcToolbarItem: no toolbar item 'Nope'. (line 4)",
        "keys.ps1: Add-PcToolbarItem 'Lost': no toolbar item 'Nope' to place it next to. (line 6)",
        "keys.ps1: Add-PcToolbarItem 'Empty': expected an action name, a { scriptblock } or -Prompt. (line 7)",
      ])
      const t = def.toolbar!.map((x) => (x.separator ? '-' : x.title))
      expect(t[0]).toBe('Back')
      expect(def.toolbar![0].action).toBe('forward')
      expect(t.slice(t.indexOf('Find'), t.indexOf('Find') + 2)).toEqual(['Find', 'Hash'])
      expect(def.toolbar![t.indexOf('Hash')]).toMatchObject({ icon: 'check', tooltip: 'SHA-256', script: 'Get-FileHash $selPaths' })
      expect(t).not.toContain('Hotlist')
      expect(t.slice(-3)).toEqual(['-', 'Ask', 'Lost'])
      expect(def.toolbar![t.indexOf('Ask')]).toMatchObject({ prompt: 'What is this?', edit: true })

      const cleared = join(dir, 'keys-toolbar-clear.ps1')
      writeFileSync(cleared, ['Clear-PcKeys -Toolbar', "Add-PcToolbarItem 'Only' find"].join('\n'))
      const c = await loadKeys(cleared)
      expect(c.toolbar!.map((x) => x.title)).toEqual(['Only'])
      expect(c.menu).toEqual(startupKeys!.menu)
      await loadKeys('')
    }, 20000)

    it('adds, places and removes hotlist entries, and runs -Items in the pool', async () => {
      const file = join(dir, 'keys-hotlist.ps1')
      writeFileSync(
        file,
        [
          "Add-PcHotlistItem 'Logs' 'C:\\logs' -Icon fileText",
          "Add-PcHotlistItem 'Temp' -Items { [IO.Path]::GetTempPath(); [pscustomobject]@{ Path = 'HKCU:\\Software'; Name = 'Software'; Icon = 'key' } }",
          "Add-PcHotlistItem 'First' 'C:\\' -Before 'Logs'",
          "Add-PcHotlistItem 'Gone' 'C:\\gone'",
          "Remove-PcHotlistItem 'Gone', 'Nope'",
          "Add-PcHotlistItem 'Both' 'C:\\' -Items { 'x' }",
          "Add-PcHotlistItem 'Neither'",
          "Add-PcHotlistItem 'Broken' -Items { throw 'boom' }",
        ].join('\n'),
      )
      try {
        const def = await loadKeys(file)
        expect(def.errors).toEqual([
          "keys.ps1: Remove-PcHotlistItem: no hotlist entry 'Nope'. (line 5)",
          "keys.ps1: Add-PcHotlistItem 'Both': give -Path or -Items, not both. (line 6)",
          "keys.ps1: Add-PcHotlistItem 'Neither': give a -Path or -Items { … }. (line 7)",
        ])
        expect(def.hotlist!.map((h) => h.title)).toEqual(['First', 'Logs', 'Temp', 'Broken'])
        expect(def.hotlist![1]).toMatchObject({ title: 'Logs', path: 'C:\\logs', icon: 'fileText' })
        const scripts = def.hotlist!.filter((h) => h.script).map((h) => h.script!)
        const results = await s.request('hotlistItems', { scripts })
        expect(results).toHaveLength(2)
        expect(results[0].error).toBeNull()
        // TEMP may be an 8.3 short path (C:\Users\RUNNER~1\…) where .NET gives the long one: compare real paths.
        expect(realpathSync.native(results[0].items[0].path).toLowerCase()).toBe(realpathSync.native(tmpdir()).toLowerCase())
        expect(results[0].items[1]).toEqual({ path: 'HKCU:\\Software', name: 'Software', icon: 'key' })
        expect(results[1]).toEqual({ items: [], error: 'boom' })

        const cleared = join(dir, 'keys-hotlist-clear.ps1')
        writeFileSync(cleared, ["Add-PcHotlistItem 'A' 'C:\\'", 'Clear-PcKeys -Hotlist'].join('\n'))
        expect((await loadKeys(cleared)).hotlist).toEqual([])
      } finally {
        await loadKeys('')
      }
    }, 20000)

    it('defines, stacks and removes Set-PcColor rules (#197)', async () => {
      const file = join(dir, 'keys-colors.ps1')
      writeFileSync(
        file,
        [
          "Set-PcColor '*.ps1', '*.psm1' brightCyan",
          "Set-PcColor '*.zip', '*.7z' orange -Bold",
          'Set-PcColor -Directory -Attribute Hidden, l -Dim -NoBold',
          "Set-PcColor '*.log' -OlderThan 30d -Dim",
          // A colour without a pattern is the colour, not a name.
          "Set-PcColor -File -LargerThan 1GB -NewerThan '1.5h' \"$([char]27)[38;5;208m\"",
          "Set-PcColor '*.bicep' '#C0F' -Provider FileSystem -Path 'D:\\infra\\*' -Tag git",
          "Set-PcColor '*.x' nope",
          "Set-PcColor '*.y'",
          "Set-PcColor -Attribute Odd -Dim",
          "Set-PcColor '*.z' -OlderThan soon -Dim",
          "Remove-PcColor '*.zip'",
          "Remove-PcColor '*.none'",
        ].join('\n'),
      )
      try {
        const def = await loadKeys(file)
        expect(def.errors).toEqual([
          "keys.ps1: Set-PcColor '*.x': 'nope' is not a colour: use yellow, orange, red, pink, purple, green, blue, an ANSI name (brightRed…), #rrggbb or an escape sequence. (line 7)",
          "keys.ps1: Set-PcColor '*.y': give a colour or -Bold, -Italic, -Dim, -Strike. (line 8)",
          "keys.ps1: Set-PcColor: 'Odd' is not an attribute (ReadOnly, Hidden, System, Archive, ReparsePoint). (line 9)",
          "keys.ps1: Set-PcColor '*.z': -OlderThan 'soon' is not an age (30d, 12h, 90m, 2w, 1y, a number of days or a [timespan]). (line 10)",
          "keys.ps1: Remove-PcColor '*.none': no colour rule to remove. (line 12)",
        ])
        const c = def.colors!
        expect(c).toHaveLength(6)
        expect(c[0]).toMatchObject({ pattern: ['*.ps1', '*.psm1'], target: 'all', style: { c: 'ansi:14' }, label: '*.ps1, *.psm1' })
        expect(c[1]).toMatchObject({ pattern: ['*.7z'], style: { c: 'orange', b: true } })
        expect(c[2]).toMatchObject({ pattern: [], target: 'dir', attr: 'hl', style: { d: true, b: false } })
        expect(c[3]).toMatchObject({ pattern: ['*.log'], older: 30 * 86_400_000, style: { d: true } })
        expect(c[4]).toMatchObject({ target: 'file', larger: 1024 ** 3, newer: 1.5 * 3_600_000, style: { c: '#ff8700' } })
        expect(c[5]).toMatchObject({ style: { c: '#cc00ff' }, scope: { provider: ['FileSystem'], path: ['D:\\infra\\*'], tag: ['git'] } })

        const cleared = join(dir, 'keys-colors-clear.ps1')
        writeFileSync(cleared, ["Set-PcColor '*' red", 'Clear-PcKeys -Colors', "Set-PcColor '*.md' -Italic"].join('\n'))
        expect((await loadKeys(cleared)).colors!.map((r) => r.pattern)).toEqual([['*.md']])
      } finally {
        await loadKeys('')
      }
    }, 20000)

    it('adds colour rules to the user keys.ps1 through the colour dialog (#197)', async () => {
      const file = join(dir, 'keys-colors-add.ps1')
      writeFileSync(file, "Set-PcKey F12 view") // no line end: the rule goes on a line of its own
      try {
        await loadKeys(file)
        const dlg = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-PcColorDialog ${q(join(dir, 'Notes.TXT'))}, ${q(join(dir, 'Makefile'))}` })
        const d = await dlg
        expect(d.title).toBe('Colour files and folders')
        const values = (over: Record<string, unknown>) => ({ Pattern: '*.txt, Makefile', Kind: 'Files', Color: 'blue', Other: '', Bold: false, Italic: false, Dim: false, Strike: false, ...over })
        expect(d.fields.find((f) => f.name === 'Pattern')?.default).toBe('*.txt, Makefile')
        expect(d.fields.find((f) => f.name === 'Kind')?.default).toBe('Files')
        expect(await s.request('dialogPreview', { dialog: d.id, values: values({ Bold: true }) })).toMatchObject({
          rows: [["Set-PcColor '*.txt', 'Makefile' -Color 'blue' -Bold -File"]],
          states: ['changed'],
        })
        const bad = await s.request('dialogPreview', { dialog: d.id, values: values({ Other: '#12' }) })
        expect(bad.states).toEqual(['error'])
        expect(bad.rows[0][0]).toContain('#12')

        const keys = waitFor(s, 'keys')
        const reply = await s.request('dialogOk', { dialog: d.id, values: values({ Color: 'none', Other: '#ff8800', Dim: true }) })
        expect(reply?.success).toBe(true)
        const def = (await keys).def
        expect(readFileSync(file, 'utf8')).toBe("Set-PcKey F12 view\r\nSet-PcColor '*.txt', 'Makefile' -Color '#ff8800' -Dim -File\r\n")
        expect(def.colors).toEqual([expect.objectContaining({ pattern: ['*.txt', 'Makefile'], target: 'file', style: { c: '#ff8800', d: true } })])

        // Typed with nothing to set: an error, and the file stays as it is.
        const failed = await s.request('run', { kind: 'typed', script: "Add-PcColorRule '*.md'" })
        expect(failed?.success).toBe(false)
        expect(readFileSync(file, 'utf8').split('\r\n')).toHaveLength(3)
      } finally {
        await loadKeys('')
      }
    }, 30000)

    it('lists the common folders that exist', async () => {
      const folders = await s.request('hotlistFolders', { scriptsPath: '' })
      const home = folders.find((f) => f.group === 'Folders' && f.name === 'Home')
      expect(home?.path.toLowerCase()).toBe(homedir().toLowerCase())
      expect(home?.icon).toBe('home')
      expect(folders.some((f) => f.name === 'Temp' && f.group === 'System')).toBe(true)
      for (const f of folders) expect(existsSync(f.path)).toBe(true)
    })

    it('sends scriptblocks as text that can call functions defined in the file', async () => {
      const file = join(dir, 'keys-ok.ps1')
      const result = join(dir, 'hello.txt')
      writeFileSync(
        file,
        [
          "function Get-PcHello { 'hello from keys.ps1' }",
          `Set-PcKey ctrl+shift+h -Title 'Hello' -Silent { Get-PcHello | Set-Content -LiteralPath ${q(result)} }`,
          'Set-PcKey F5 copy',
          "Add-PcMenuItem 'Hi' -Extension .TXT,md { Get-PcHello }",
          'Add-PcMenuItem -Separator',
        ].join('\n'),
      )
      const def = await loadKeys(file)
      expect(def.errors).toEqual([])
      // The user's file adds to the defaults.
      expect(def.keys.length).toBe(startupKeys!.keys.length + 2)
      const h = def.keys[def.keys.length - 2]
      expect(h).toMatchObject({ chord: 'ctrl+shift+h', title: 'Hello', silent: true, terminal: false })
      expect(def.menu.at(-2)).toMatchObject({ title: 'Hi', target: 'file', ext: ['txt', 'md'] })
      expect(def.menu.at(-1)).toMatchObject({ separator: true })
      await s.request('run', { kind: 'silent', script: h.script! })
      expect(readFileSync(result, 'utf8').trim()).toBe('hello from keys.ps1')
    }, 20000)

    it('reports errors of a broken file and keeps the session working', async () => {
      const file = join(dir, 'keys-bad.ps1')
      writeFileSync(file, ['Set-PcKey Ctrl+Banana copy', 'Set-PcKey F9 copy -Bogus 1', 'Set-PcKey F2 reread', "throw 'boom'", 'Set-PcKey F3 view'].join('\n'))
      const def = await loadKeys(file)
      // Each bad line is reported; the lines after it, even after a throw, still load, and so do the defaults.
      expect(def.keys.slice(startupKeys!.keys.length).map((k) => k.chord)).toEqual(['F2', 'F3'])
      expect(def.errors.join('\n')).toMatch(/Ctrl\+Banana/)
      expect(def.errors.join('\n')).toMatch(/Bogus/)
      expect(def.errors.join('\n')).toMatch(/^keys\.ps1: .*boom \(line 4\)/m)
      // Each error's exception type, for the app's log.
      expect(def.errorTypes).toHaveLength(def.errors.length)
      expect(def.errorTypes![def.errors.findIndex((e) => e.includes('boom'))]).toBe('RuntimeException')
      expect(def.errorTypes![def.errors.findIndex((e) => e.includes('Bogus'))]).toMatch(/^ParameterBinding\w*Exception$/)
      const l = await s.request('list', { path: dir })
      expect(l.items.length).toBeGreaterThan(0)
      // Back to the defaults alone for the tests that follow.
      const back = await loadKeys('')
      expect(back.errors).toEqual([])
      expect(back.keys).toEqual(startupKeys!.keys)
    }, 20000)

    it('lets the user file override and remove default keys, commands and menu entries', async () => {
      const file = join(dir, 'keys-overlay.ps1')
      writeFileSync(
        file,
        [
          'Set-PcKey F5 view',
          'Remove-PcKey F8, Shift+Del',
          "Add-PcMenuItem 'copy' { 'mine' }",
          "Remove-PcMenuItem 'Delete'",
          "Add-PcCommand zip -Title 'Mine' { 'mine' }",
          'Add-PcCommand extra { 1 }',
          "Remove-PcMenuItem 'Nope'",
        ].join('\n'),
      )
      const def = await loadKeys(file)
      expect(def.errors).toEqual(["keys.ps1: Remove-PcMenuItem: no menu entry 'Nope'. (line 7)"])
      const km = keymapFromDef(def.keys)
      expect(km.map.get('F5')).toBe('view')
      expect(km.map.has('F8')).toBe(false)
      expect(km.map.has('Shift+Del')).toBe(false)
      expect(km.map.get('Del')).toBe('delete')
      // Replaced in place, not appended.
      const titles = startupKeys!.menu.map((m) => m.title)
      const copyAt = titles.indexOf('Copy')
      expect(def.menu[copyAt]).toMatchObject({ title: 'copy', script: "'mine'" })
      expect(def.menu.map((m) => m.title)).not.toContain('Delete')
      expect(def.commands.map((c) => c.name)).toEqual(['zip', 'color-items', 'install-skill', 'extra'])
      expect(def.commands[0].title).toBe('Mine')

      const placed = join(dir, 'keys-placed.ps1')
      writeFileSync(
        placed,
        [
          "Add-PcMenuItem 'First' -Before 'Open' { 1 }",
          "Add-PcMenuItem 'Hash' -After 'copy' { 2 }",
          "Add-PcMenuItem -Separator -After 'Hash'",
          "Add-PcMenuItem 'View' -File view -After 'Properties'",
          "Add-PcMenuItem 'Lost' -Before 'Nope' { 3 }",
          "Add-PcMenuItem 'Both' -Before 'Open' -After 'Open' { 4 }",
        ].join('\n'),
      )
      const p = await loadKeys(placed)
      expect(p.errors).toEqual([
        "keys.ps1: Add-PcMenuItem 'Lost': no menu entry 'Nope' to place it next to. (line 5)",
        "keys.ps1: Add-PcMenuItem 'Both': give -Before or -After, not both. (line 6)",
      ])
      const pt = p.menu.map((m) => (m.separator ? '-' : m.title))
      expect(pt.slice(0, 2)).toEqual(['First', 'Open'])
      expect(pt.slice(pt.indexOf('Copy'), pt.indexOf('Copy') + 3)).toEqual(['Copy', 'Hash', '-'])
      expect(pt.filter((t) => t === 'View')).toHaveLength(1) // moved, not duplicated
      expect(pt.slice(-3)).toEqual(['Properties', 'View', 'Lost'])

      // Submenus (-Menu, API 1.11): titles are unique per submenu, a submenu is an anchor, -Menu alone removes one.
      const sub = join(dir, 'keys-submenu.ps1')
      writeFileSync(
        sub,
        [
          "Add-PcMenuItem '50 %' { 'r50' } -Menu 'Resize' -After 'Calculate size'",
          "Add-PcMenuItem 'Max 1920' { 'r1920' } -Menu 'Resize' -After '50 %'",
          "Add-PcMenuItem -Separator -Menu 'Resize' -After '50 %'",
          "Add-PcMenuItem 'Light' { 'q85' } -Menu 'Reduce size' -After 'Resize'",
          "Add-PcMenuItem '50 %' { 'other' } -Menu 'Reduce size'",
          "Add-PcMenuItem '50 %' { 'r50 again' } -Menu 'Resize'",
          "Add-PcMenuItem 'Gone' { 1 } -Menu 'Scratch'",
          "Remove-PcMenuItem -Menu 'Scratch'",
          "Remove-PcMenuItem 'Light' -Menu 'Nope'",
        ].join('\n'),
      )
      const m = await loadKeys(sub)
      expect(m.errors).toEqual(["keys.ps1: Remove-PcMenuItem: no menu entry 'Light' in 'Nope'. (line 9)"])
      const mt = m.menu.map((e) => (e.separator ? `${e.menu ?? ''}:-` : `${e.menu ?? ''}:${e.title}`))
      const at = mt.indexOf(':Calculate size')
      // Without -Before/-After, a new entry of a submenu goes after its last entry.
      expect(mt.slice(at, at + 7)).toEqual([':Calculate size', 'Resize:50 %', 'Resize:-', 'Resize:Max 1920', 'Reduce size:Light', 'Reduce size:50 %', ':Extract here'])
      expect(m.menu.find((e) => e.menu === 'Resize' && e.title === '50 %')).toMatchObject({ script: "'r50 again'" })
      expect(mt.some((t) => t.startsWith('Scratch:'))).toBe(false)

      const cleared = join(dir, 'keys-clear.ps1')
      writeFileSync(cleared, ['Clear-PcKeys -Keys -Menu', 'Set-PcKey F5 copy'].join('\n'))
      const c = await loadKeys(cleared)
      expect(c.keys.map((k) => k.chord)).toEqual(['F5'])
      expect(c.menu).toEqual([])
      expect(c.commands.map((x) => x.name)).toEqual(['zip', 'color-items', 'install-skill'])
      await loadKeys('')
    }, 20000)

    it('binds agent prompts to keys, menu entries and named prompts', async () => {
      const file = join(dir, 'keys-prompts.ps1')
      writeFileSync(
        file,
        [
          "Set-PcKey Ctrl+Alt+Q -Prompt 'Summarize the selected files' -Title 'Summarize'",
          "Add-PcMenuItem 'Rename with the agent…' -Prompt 'Rename these files: ' -Edit -File",
          "Add-PcPrompt Explain-Folder 'What is in this folder?' -Title 'Explain this folder'",
          'Set-PcKey Ctrl+Alt+W Explain-Folder',
          "Set-PcKey Ctrl+Alt+X view -Prompt 'both'",
          'Set-PcKey Ctrl+Alt+Y',
          "Add-PcMenuItem 'Empty' -Prompt ' '",
        ].join('\n'),
      )
      const def = await loadKeys(file)
      expect(def.errors).toEqual([
        'keys.ps1: Set-PcKey Ctrl+Alt+X: give an action, a { scriptblock } or -Prompt, not both. (line 5)',
        'keys.ps1: Set-PcKey Ctrl+Alt+Y: expected an action name, a { scriptblock } or -Prompt. (line 6)',
        "keys.ps1: Add-PcMenuItem 'Empty': the prompt is empty. (line 7)",
      ])
      const added = def.keys.slice(startupKeys!.keys.length)
      expect(added[0]).toMatchObject({ chord: 'Ctrl+Alt+Q', prompt: 'Summarize the selected files', edit: false, title: 'Summarize' })
      expect(added[0].script).toBeUndefined()
      expect(added[1]).toMatchObject({ chord: 'Ctrl+Alt+W', action: 'Explain-Folder' })
      expect(def.menu.at(-1)).toMatchObject({ title: 'Rename with the agent…', prompt: 'Rename these files: ', edit: true, target: 'file' })
      expect(def.commands.at(-1)).toMatchObject({ name: 'Explain-Folder', title: 'Explain this folder', prompt: 'What is in this folder?', edit: false })
      await loadKeys('')
    }, 20000)
  })
})

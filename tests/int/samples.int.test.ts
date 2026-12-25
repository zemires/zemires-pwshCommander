// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the documented sample plugins (docs/plugin-sample) and ShellExtensions.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { keymapFromDef } from '../../src/renderer/src/lib/keys'
import { q } from '../../src/renderer/src/lib/ps'
import { hasGit, testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogEvent, DialogPreview, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('documented sample plugin', () => {
    const sample = resolve(testsDir, '../docs/plugin-sample/Hashes')

    it('every shipped and sample plugin passes Test-PcPlugin', async () => {
      const folders = [resolve(testsDir, '../resources/plugins'), resolve(testsDir, '../docs/plugin-sample')]
        .flatMap((p) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(p, d.name)))
        .filter((d) => existsSync(join(d, 'plugin.psd1')))
      expect(folders.length).toBeGreaterThanOrEqual(6)
      const json = await evaluate(`@(${folders.map(q).join(', ')} | Test-PcPlugin 3>$null | Select-Object Name, Status, Problems) | ConvertTo-Json -Compress -Depth 3`)
      const results = JSON.parse(json) as { Name: string; Status: string; Problems: string[] }[]
      expect(results.map((r) => ({ name: r.Name, status: r.Status, problems: r.Problems }))).toEqual(
        results.map((r) => ({ name: r.Name, status: 'ok', problems: [] })),
      )
      expect(results).toHaveLength(folders.length)
    }, 60000)

    it('ShellExtensions: terminal and Explorer commands with their keys, VS Code only when installed', async () => {
      const copy = join(userDir, 'ShellExtensions')
      cpSync(resolve(testsDir, '../resources/plugins/ShellExtensions'), copy, { recursive: true })
      const dir = join(root, 'shellext')
      mkdirSync(join(dir, 'sub [1]'), { recursive: true })
      writeFileSync(join(dir, 'a.txt'), '1')
      // A fake VS Code: <install>\bin\code.cmd and <install>\Code.exe; no other install folder is seen.
      const vscode = join(root, 'fake-vscode')
      mkdirSync(join(vscode, 'bin'), { recursive: true })
      writeFileSync(join(vscode, 'bin', 'code.cmd'), '@echo off')
      writeFileSync(join(vscode, 'Code.exe'), '')
      const vars = ['PATH', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']
      const saved = await evaluate(`@(${vars.map((v) => `[Environment]::GetEnvironmentVariable(${q(v)})`).join(', ')}) | ConvertTo-Json -Compress`)
      const setEnv = (values: (string | null)[]): Promise<unknown> =>
        s.request('run', {
          kind: 'silent',
          script: vars.map((v, i) => `[Environment]::SetEnvironmentVariable(${q(v)}, ${values[i] === null ? '$null' : q(values[i]!)})`).join('; '),
        })
      const none = join(root, 'no-programs')
      try {
        const sys = await evaluate(`[Environment]::SystemDirectory`)
        await setEnv([sys, none, none, none])
        let { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'ShellExtensions')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('ShellExtensions'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['terminalHere', 'explorerHere']))
        expect(def.commands.map((c) => c.name)).not.toContain('vscodeHere')
        const km = keymapFromDef(def.keys)
        expect(km.map.get('Ctrl+T')).toBe('terminalHere')
        expect(km.map.get('Ctrl+E')).toBe('explorerHere')
        const titles = def.menu.map((m) => m.title)
        expect(titles.slice(titles.indexOf('Calculate size'), titles.indexOf('Calculate size') + 3)).toEqual([
          'Calculate size',
          'Open in new terminal',
          'Open in Windows Explorer',
        ])
        for (const [title, action] of [['Open in new terminal', 'terminalHere'], ['Open in Windows Explorer', 'explorerHere']])
          expect(def.menu.find((m) => m.title === title)).toMatchObject({ target: 'dir', action, scope: { provider: ['FileSystem'] } })
        expect(titles).not.toContain('Open in VS Code')

        // Folders: a file gives its own, each once, none = the panel's folder ($source, else the current folder).
        const folders = await evaluate(`(Get-ShellFolder @(${q(join(dir, 'a.txt'))}, ${q(join(dir, 'sub [1]'))}, ${q(dir)}, ${q(join(dir, 'missing'))})) -join '|'`)
        expect(folders).toBe(`${dir}|${join(dir, 'sub [1]')}`)
        const fallback = await evaluate(
          `Push-Location -LiteralPath ${q(dir)}; $e = @($source, $PWD.ProviderPath | ForEach-Object { if ($_) { Get-Item -LiteralPath $_ -Force -ErrorAction Ignore } } | Where-Object { $_ -is [IO.DirectoryInfo] })[0].FullName; "$((Get-ShellFolder @()) -join '|')|$e"; Pop-Location`,
        )
        const [got, want] = fallback.split('|')
        expect(want).toBeTruthy()
        expect(got).toBe(want)
        expect(await evaluate(`(ConvertTo-ShellArgument 'C:\\') + (ConvertTo-ShellArgument 'C:\\a b')`)).toBe('"C:\\\\""C:\\a b"')

        await setEnv([`${join(vscode, 'bin')};${sys}`, none, none, none])
        ;({ def } = await reload())
        expect(await evaluate('Get-VSCodePath')).toBe(join(vscode, 'Code.exe'))
        expect(def.commands.find((c) => c.name === 'vscodeHere')).toMatchObject({ title: 'Open in Visual Studio Code', scope: { provider: ['FileSystem'] } })
        const code = def.menu.find((m) => m.title === 'Open in VS Code')
        expect(code).toMatchObject({ action: 'vscodeHere', scope: { provider: ['FileSystem'] } })
        expect(code?.target ?? 'all').toBe('all') // files and folders
        expect(def.menu.map((m) => m.title).indexOf('Open in VS Code')).toBe(def.menu.map((m) => m.title).indexOf('Open in Windows Explorer') + 1)
      } finally {
        await setEnv(JSON.parse(saved) as (string | null)[])
        rmSync(copy, { recursive: true, force: true })
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('Renamer: its dialog previews the new names and renames on OK', async () => {
      const copy = join(userDir, 'Renamer')
      cpSync(resolve(testsDir, '../docs/plugin-sample/Renamer'), copy, { recursive: true })
      const dir = join(root, 'renamer')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'a.txt'), '1')
      writeFileSync(join(dir, 'ba.txt'), '2')
      // A typographic quote is a quote to PowerShell: the command must still name this file, and nothing else.
      writeFileSync(join(dir, 'it\u2019s a.txt'), '3')
      const show = async (): Promise<DialogEvent> => {
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-PcRenamer -Items (Get-ChildItem -LiteralPath ${q(dir)} | Sort-Object Name)` })
        return ev
      }
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Renamer')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Renamer'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toContain('renamer')
        expect(def.menu.find((m) => m.title === 'Rename with pattern…')).toMatchObject({ scope: { provider: ['FileSystem'], path: [] } })
        let d = await show()
        expect(d).toMatchObject({ title: 'Rename with pattern', ok: 'Rename', preview: true })
        expect(d.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['Find:text', 'Replace:text', 'Regex:bool', 'Case:choice'])
        // The listing pool loads the plugin in the background: wait until the preview works.
        const values = { Find: 'a', Replace: 'x', Regex: false, Case: 'Upper' }
        let preview: DialogPreview | null = null
        for (let i = 0; i < 100 && !preview; i++) {
          preview = await s.request('dialogPreview', { dialog: d.id, values }).catch(() => null)
          if (!preview) await new Promise((r) => setTimeout(r, 100))
        }
        expect(preview).toEqual({
          columns: ['Name', 'New name'],
          rows: [
            ['a.txt', 'X.TXT'],
            ['ba.txt', 'BX.TXT'],
            ['it\u2019s a.txt', 'IT\u2019S X.TXT'],
          ],
          more: false,
        })
        await expect(s.request('dialogPreview', { dialog: d.id, values: { ...values, Regex: true, Find: '(' } })).rejects.toThrow(/regular expression/i)
        const reply = await s.request('dialogOk', { dialog: d.id, values: { ...values, Case: 'Keep' } })
        expect(reply?.success).toBe(true)
        expect(await evaluate(`(Get-ChildItem -LiteralPath ${q(dir)} | Sort-Object Name).Name -join ','`)).toBe('bx.txt,it\u2019s x.txt,x.txt')
        // Nothing to rename: the command says so instead of typing nothing.
        d = await show()
        await expect(s.request('dialogOk', { dialog: d.id, values: { Find: 'zzz', Replace: 'y', Regex: false, Case: 'Keep' } })).rejects.toThrow(/Nothing to rename/)
        await s.request('dialogClose', { dialog: d.id })
      } finally {
        rmSync(copy, { recursive: true, force: true })
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it.skipIf(!hasGit)("GitStatus: shows each file's git state", async () => {
      const copy = join(userDir, 'GitStatus')
      cpSync(resolve(testsDir, '../docs/plugin-sample/GitStatus'), copy, { recursive: true })
      const repo = join(root, 'repo')
      mkdirSync(join(repo, 'sub'), { recursive: true })
      const git = (...args: string[]): void => void execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
      try {
        git('init', '-q')
        writeFileSync(join(repo, 'clean.txt'), 'a')
        writeFileSync(join(repo, 'mod.txt'), 'a')
        git('add', '.')
        git('commit', '-q', '-m', 'init')
        writeFileSync(join(repo, 'mod.txt'), 'b')
        writeFileSync(join(repo, 'new.txt'), 'a')
        writeFileSync(join(repo, 'sub', 'x.txt'), 'a')
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'GitStatus')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('GitStatus'))).toEqual([])
        const l = await s.request('list', { path: repo })
        const col = l.columns?.findIndex((c) => c.name === 'Git') ?? -1
        expect(col).toBeGreaterThanOrEqual(0)
        expect(l.columns?.[col].error).toBeUndefined()
        const cell = (n: string): string | undefined => l.items.find((i) => i.n === n)?.c?.[col]
        expect([cell('clean.txt'), cell('mod.txt'), cell('new.txt'), cell('sub')]).toEqual(['', 'M', '?', '?'])
        // Outside a repository: empty cells.
        const outside = await s.request('list', { path: root })
        expect(outside.items.every((i) => (i.c?.[outside.columns?.findIndex((c) => c.name === 'Git') ?? 0] ?? '') === '')).toBe(true)
      } finally {
        rmSync(copy, { recursive: true, force: true })
        rmSync(repo, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('Duplicates: lists duplicate files with its actions', async () => {
      const copy = join(userDir, 'Duplicates')
      cpSync(resolve(testsDir, '../docs/plugin-sample/Duplicates'), copy, { recursive: true })
      const dir = join(root, 'dups')
      mkdirSync(join(dir, 'sub'), { recursive: true })
      writeFileSync(join(dir, 'a.txt'), 'same')
      writeFileSync(join(dir, 'sub', 'b.txt'), 'same')
      writeFileSync(join(dir, 'c.txt'), 'diff')
      writeFileSync(join(dir, 'empty1.txt'), '')
      writeFileSync(join(dir, 'empty2.txt'), '')
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Duplicates')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Duplicates'))).toEqual([])
        expect(def.commands.find((c) => c.name === 'duplicates')).toMatchObject({ scope: { provider: ['FileSystem'], path: [] } })
        const ev = waitFor(s, 'list')
        await s.request('run', { kind: 'silent', script: `Find-PcDuplicates ${q(dir)}` })
        const l = await ev
        expect(l.title).toBe('Duplicates in dups')
        expect(l.items.map((i) => i.p)).toEqual([join(dir, 'a.txt'), join(dir, 'sub', 'b.txt')])
        expect(l.actions?.map((a) => [a.chord, a.drop])).toEqual([
          ['Del', true],
          ['Ctrl+H', false],
        ])
      } finally {
        rmSync(copy, { recursive: true, force: true })
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('Describers: Markdown and facts describers, matched, explained by Get-PcDescriber, used by describe (#174)', async () => {
      const copy = join(userDir, 'Describers')
      cpSync(resolve(testsDir, '../docs/plugin-sample/Describers'), copy, { recursive: true })
      const dir = join(root, 'describers-case')
      mkdirSync(join(dir, 'Invoices'), { recursive: true })
      const invoice = join(dir, 'Invoices', 'acme.pdf')
      writeFileSync(invoice, '%PDF-1.4\n')
      writeFileSync(join(dir, 'a.txt'), 'x')
      const sums = join(dir, 'files.sha256')
      writeFileSync(sums, `${'ab'.repeat(32)}  a.txt\n${'cd'.repeat(32)}  gone.txt\n`)
      const other = join(root, 'plain-note.txt')
      writeFileSync(other, 'hello')
      // The user's own folder: one describer, one with a mistake.
      const mine = join(root, 'my-describers')
      mkdirSync(mine, { recursive: true })
      writeFileSync(join(mine, 'notes.md'), "---\nextension: [txt]\npath: ['*\\describers-case\\*']  # mine\n---\nSay what the note is about.\n")
      writeFileSync(join(mine, 'broken.md'), '---\ncolour: red\npriority: high\n---\nx\n')
      await s.request('run', { kind: 'silent', script: `$global:__pcDescribersPath = ${q(mine)}` })
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Describers')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Describers'))).toEqual([])
        expect(def.errors).toEqual(
          expect.arrayContaining([
            "describer broken.md: unknown key 'colour' (name, extension, provider, path, contains, kind, maxBytes, priority, version, tools, vision) (line 2)",
            'describer broken.md: priority must be a number from -1000 to 1000 (line 3)',
          ]),
        )

        // The Markdown describer of the plugin (path and extension, priority 10).
        const inv = await s.request('describe', { path: invoice, maxBytes: 4096, provider: 'FileSystem' })
        expect(inv).toMatchObject({ describer: 'invoice', provider: 'FileSystem' })
        expect(inv.instructions).toMatch(/^This is an invoice\./)
        expect(inv.version).toMatch(/^1\.0\.0-[0-9a-f]{12}$/)

        // The facts script: its rows after the app's, its summary and Markdown.
        const c = await s.request('describe', { path: sums, maxBytes: 4096 })
        expect(c.describer).toBe('checksum-file')
        expect(c.facts.summary).toBe('Checksum file, 2 files')
        const value = (label: string): string | undefined => c.facts.rows.find((r) => r.label === label)?.value
        expect([value('Files listed'), value('Algorithm'), value('Missing files')]).toEqual(['2', 'SHA256', '1'])
        expect(c.facts.rows.findIndex((r) => r.label === 'Files listed')).toBeGreaterThan(c.facts.rows.findIndex((r) => r.label === 'SHA-256'))
        expect(c.facts.markdown).toContain('Missing: `gone.txt`')
        expect(c.instructions).toContain('This is a checksum file')

        // The user's describer; elsewhere the built-in one with its shipped instructions.
        expect(await s.request('describe', { path: join(dir, 'a.txt'), maxBytes: 4096 })).toMatchObject({ describer: 'notes', instructions: 'Say what the note is about.' })
        const plain = await s.request('describe', { path: other, maxBytes: 4096 })
        expect(plain.describer).toBe('generic')
        expect(plain.instructions).toMatch(/^Explain what this file is and what it is for\./)
        expect(plain.version).toMatch(/^2\/[0-9a-f]{12}$/)

        const why = JSON.parse(await evaluate(`Get-PcDescriber -Path ${q(invoice)} | ConvertTo-Json -Compress`)) as Record<string, unknown>
        expect(why).toMatchObject({ Describer: 'invoice', Provider: 'FileSystem', Kind: 'file', Source: 'plugin Describers (invoice.md)' })
        expect(why.Reason).toBe('extension pdf, xml; path *\\Invoices\\*, *\\Rechnungen\\*; priority 10')
        expect(JSON.parse(await evaluate(`Get-PcDescriber -Path ${q(other)} | ConvertTo-Json -Compress`))).toMatchObject({ Describer: '(built-in)' })
        expect(await evaluate(`(Get-PcDescriber | ForEach-Object Name) -join ','`)).toBe('checksum-file,invoice,notes')
        expect(await evaluate(`(Test-PcPlugin ${q(copy)} 3>$null).Describers -join ','`)).toBe('checksum-file,invoice')

        // A describer facts that fail: the app's facts stay, with a note.
        await s.request('run', { kind: 'silent', script: `Register-PcDescriber failing -Extension sha256 -Priority 50 -Facts { throw 'no luck' }` })
        const f = await s.request('describe', { path: sums, maxBytes: 4096 })
        expect(f.describer).toBe('failing')
        expect(f.facts.markdown).toContain('The facts of failing failed: no luck')
        await s.request('run', { kind: 'silent', script: 'Unregister-PcDescriber failing; Unregister-PcDescriber checksum-file' })
        expect((await s.request('describe', { path: sums, maxBytes: 4096 })).describer).toBe('generic')
      } finally {
        await s.request('run', { kind: 'silent', script: `$global:__pcDescribersPath = ''` })
        rmSync(copy, { recursive: true, force: true })
        rmSync(dir, { recursive: true, force: true })
        rmSync(mine, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('Describers: images for vision, parts and images from a facts script, a folder\'s well-known files (#174 PR 6)', async () => {
      const dir = join(root, 'vision-case')
      mkdirSync(join(dir, 'project'), { recursive: true })
      const png = join(dir, 'dot.png')
      writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
      const album = join(dir, 'trip.album')
      writeFileSync(album, 'dot.png\n')
      writeFileSync(join(dir, 'project', 'package.json'), '{ "name": "demo-app", "scripts": { "build": "vite build" } }\n')
      writeFileSync(join(dir, 'project', 'README.md'), '# Demo app\n\nA small demo.\n')
      writeFileSync(join(dir, 'project', 'index.js'), 'console.log(1)\n')
      try {
        // The built-in image describer wants images: one JPEG with vision asked, none without.
        const seen = await s.request('describe', { path: png, maxBytes: 4096, vision: true })
        expect(seen.describer).toBe('image')
        expect(seen.images).toHaveLength(1)
        expect(seen.images![0].mime).toBe('image/jpeg')
        expect(seen.images![0].data.startsWith('/9j/')).toBe(true)
        expect((await s.request('describe', { path: png, maxBytes: 4096 })).images).toBeUndefined()

        // A -Vision describer whose facts return parts and images (relative to the file's folder).
        await s.request('run', {
          kind: 'silent',
          script:
            "Register-PcDescriber album -Extension album -Vision -Instructions 'An album.' -Facts { param($Path) @{ Summary = 'Album'; Parts = @(@{ Title = 'Day 1'; Text = 'beach' }, @{ Title = 'Day 2'; Text = 'hills' }); Images = @('dot.png', 'missing.png') } }",
        })
        const a = await s.request('describe', { path: album, maxBytes: 4096, vision: true })
        expect(a).toMatchObject({ describer: 'album', parts: [{ title: 'Day 1', text: 'beach' }, { title: 'Day 2', text: 'hills' }] })
        expect(a.images).toHaveLength(1)
        expect(a.facts.markdown).toContain('The image missing.png of album was not found.')
        expect((await s.request('describe', { path: album, maxBytes: 4096 })).images).toBeUndefined()
        expect(await evaluate(`(Get-PcDescriber -Name album).Vision`)).toBe('True')

        // A Markdown describer's front matter takes vision.
        const md = JSON.parse(await evaluate(`[PwshCommander.Bridge.PcDescribers]::Parse("---\`nvision: true\`n---\`nLook.", 'v', 'v.md', 'test', '1') | ConvertTo-Json -Depth 3 -Compress`)) as { Describer: { Vision: boolean } }
        expect(md.Describer.Vision).toBe(true)

        // A folder: its well-known files' text follows the tree.
        const f = await s.request('describe', { path: join(dir, 'project'), maxBytes: 65536 })
        expect(f.facts.rows.find((r) => r.label === 'Well-known files')?.value).toBe('README.md, package.json')
        expect(f.text).toContain('## package.json')
        expect(f.text).toContain('"name": "demo-app"')
        expect(f.text).toContain('# Demo app')
        expect(f.instructions).toContain('well-known files')
      } finally {
        await s.request('run', { kind: 'silent', script: 'Unregister-PcDescriber album -ErrorAction Ignore' })
        rmSync(dir, { recursive: true, force: true })
      }
    }, 60000)

    it('LogTail: follows a file in a new tab', async () => {
      const copy = join(userDir, 'LogTail')
      cpSync(resolve(testsDir, '../docs/plugin-sample/LogTail'), copy, { recursive: true })
      const log = join(root, "it's app.log")
      writeFileSync(log, 'line\r\n')
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'LogTail')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('LogTail'))).toEqual([])
        expect(def.menu.find((m) => m.title === 'Follow in a new tab')).toMatchObject({ ext: ['log', 'txt'], target: 'file' })
        const ev = waitFor(s, 'newSession')
        await s.request('run', { kind: 'silent', script: `Start-PcLogTail ${q(log)}` })
        expect(await ev).toMatchObject({ command: `Get-Content -LiteralPath ${q(log)} -Wait -Tail 40`, title: "tail it's app.log" })
      } finally {
        rmSync(copy, { recursive: true, force: true })
        rmSync(log, { force: true })
        await reload()
      }
    }, 60000)

    it('loads without problems and adds its command, key, menu entries and toolbar button', async () => {
      const copy = join(userDir, 'Hashes')
      cpSync(sample, copy, { recursive: true })
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Hashes')).toMatchObject({ status: 'ok', version: '1.0.0', source: 'user' })
        // Its agent.md, for the agent's system prompt (API 1.15).
        expect(plugins.find((p) => p.name === 'Hashes')?.agent).toMatch(/^Checksums of files \(the Hashes sample plugin\)\.\n\n- `Get-PcChecksum/)
        expect(def.errors.filter((e) => e.includes('Hashes'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['hashes-show', 'hashes-copy', 'hashes-verify']))
        expect(def.keys).toEqual(expect.arrayContaining([expect.objectContaining({ chord: 'Ctrl+Shift+H', action: 'hashes-show' })]))
        expect(def.menu.map((m) => m.title)).toEqual(expect.arrayContaining(['Hash (SHA256)', 'Verify hashes']))
        expect(def.toolbar?.map((t) => t.title)).toContain('Hashes')

        const file = join(root, 'hello.txt')
        writeFileSync(file, 'hello')
        const sha = '2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824'
        expect(await evaluate(`(Get-PcChecksum -Path ${q(file)}).Hash`)).toBe(sha)
        writeFileSync(join(root, 'SHA256SUMS'), `${sha.toLowerCase()}  hello.txt\n`)
        expect(await evaluate(`Test-PcChecksumFile -Path ${q(join(root, 'SHA256SUMS'))} | ForEach-Object { "$($_.Name) $($_.Ok)" }`)).toBe('hello.txt True')
        // Its settings file switches the algorithm (read once, at load).
        writeFileSync(join(copy, 'settings.psd1'), "@{ Algorithm = 'MD5' }")
        await reload()
        expect(await evaluate(`(Get-PcChecksum -Path ${q(file)}).Algorithm`)).toBe('MD5')
      } finally {
        rmSync(copy, { recursive: true, force: true })
        await reload()
      }
    }, 60000)

    it('Bookmarks: a drive the panels list, with new, rename, delete and copy', async () => {
      const copy = join(userDir, 'Bookmarks')
      cpSync(resolve(testsDir, '../docs/plugin-sample/Bookmarks'), copy, { recursive: true })
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Bookmarks')).toMatchObject({ status: 'ok' })
        expect(def.errors.filter((e) => e.includes('Bookmarks'))).toEqual([])
        // Its F4 and menu entry apply in the drive only.
        expect(def.keys).toEqual(
          expect.arrayContaining([expect.objectContaining({ chord: 'F4', action: 'bookmarks-open', title: 'Open', scope: { provider: [], path: ['Bookmarks:\\'] } })]),
        )
        expect(def.menu.find((m) => m.title === 'Open in browser')).toMatchObject({ target: 'file', scope: { provider: [], path: ['Bookmarks:\\'] } })
        // The pool is replaced in the background: wait until it has the drive.
        let root1: Listing | null = null
        for (let i = 0; i < 50 && !root1; i++) {
          root1 = await s.request('list', { path: 'Bookmarks:\\' }).then((l) => l as Listing, () => null)
          if (!root1) await new Promise((r) => setTimeout(r, 200))
        }
        // Without a bookmarks.json it shows its starter bookmarks.
        expect(root1?.items.map((i) => [i.n, i.d])).toEqual([
          ['PowerShell', true],
          ['pwshCommander', false],
        ])
        expect(root1?.pcDrive).toMatchObject({ name: 'Bookmarks', ops: ['remove', 'rename', 'newItem', 'copy'] })

        // Changes are typed like the panels type them, and saved to bookmarks.json, which every runspace reads.
        await s.request('run', { kind: 'silent', script: 'New-Item -ItemType Directory -Path Bookmarks:\\Work | Out-Null' })
        await s.request('run', { kind: 'silent', script: "New-Item -Path Bookmarks:\\Work\\Docs -Value 'https://learn.microsoft.com' | Out-Null" })
        await s.request('run', { kind: 'silent', script: 'Rename-Item -LiteralPath Bookmarks:\\Work -NewName Job' })
        await s.request('run', { kind: 'silent', script: 'Remove-Item -LiteralPath Bookmarks:\\pwshCommander -Force' })
        const job = (await s.request('list', { path: 'Bookmarks:\\Job' })) as Listing
        expect(job.items.map((i) => i.n)).toEqual(['Docs'])
        expect(((await s.request('list', { path: 'Bookmarks:\\' })) as Listing).items.map((i) => i.n)).toEqual(['Job', 'PowerShell'])

        // F5 to a folder on disk: an Internet shortcut per bookmark.
        const out = join(root, 'bm-out')
        mkdirSync(out, { recursive: true })
        await s.request('run', { kind: 'silent', script: `Copy-PcDriveItem -LiteralPath Bookmarks:\\Job\\Docs -Destination ${q(out)}` })
        expect(readFileSync(join(out, 'Docs.url'), 'utf8')).toContain('URL=https://learn.microsoft.com')
      } finally {
        rmSync(copy, { recursive: true, force: true })
        await reload()
      }
    }, 60000)
  })
})

// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): Test-PcPlugin, list actions, terminal tabs and dialogs.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, waitFor } from './helpers'
import { evaluate, makePlugin, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { BridgeEvent, DialogEvent } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('Test-PcPlugin', () => {
    interface TestResult {
      Name: string
      Version: string
      Path: string
      Status: string
      Problems: string[]
      Keys: string[]
      Commands: string[]
      MenuItems: string[]
      ToolbarItems: string[]
      Drives: string[]
      Columns: string[]
      HotlistItems: string[]
      Providers: string[]
    }
    let tp: string
    const test = async (dir: string): Promise<TestResult> =>
      JSON.parse(await evaluate(`Test-PcPlugin ${q(dir)} 3>$null | ConvertTo-Json -Compress -Depth 3`)) as TestResult

    beforeAll(() => {
      tp = join(root, 'tp')
      mkdirSync(tp, { recursive: true })
    })

    it('reports what a good plugin adds', async () => {
      const d = makePlugin(tp, 'Good', { Version: '2.1.0' }, [
        'function Get-TpThing { 1 }',
        "Set-PcKey Ctrl+Alt+T { Get-TpThing }",
        "Add-PcCommand tp { Get-TpThing } -Title 'Tp thing'",
        "Add-PcMenuItem 'Tp menu' tp",
        'Add-PcMenuItem -Separator',
        "Add-PcToolbarItem 'Tp button' tp -Icon star",
        "Register-PcDrive TpDrive -List { param($Path) }",
        "Register-PcColumn -Name TpCol -Provider FileSystem -Value { '' }",
        "Add-PcHotlistItem 'Tp folder' 'C:\\'",
        "Set-PcColor '*.tp', '*.tq' green",
      ])
      expect(await test(d)).toEqual({
        Name: 'Good',
        Version: '2.1.0',
        Path: d,
        Status: 'ok',
        Problems: [],
        Keys: ['Ctrl+Alt+T'],
        Commands: ['tp'],
        MenuItems: ['Tp menu'],
        ToolbarItems: ['Tp button'],
        Drives: ['TpDrive'],
        Columns: ['TpCol'],
        HotlistItems: ['Tp folder'],
        Providers: [],
        Describers: [],
        Decorations: [],
        Colors: ['*.tp, *.tq'],
      })
    }, 30000)

    it('leaves the app as it was', async () => {
      // The Good plugin's drive and column exist only in the test's runspace.
      expect(await evaluate('$null -eq (Get-PSDrive TpDrive -ErrorAction Ignore)')).toBe('True')
      expect((await s.request('list', { path: root })).columns ?? null).toBeNull()
    }, 30000)

    it('loads the default key mappings first, and reports only what the plugin adds', async () => {
      const d = makePlugin(tp, 'Anchored', {}, [
        "Add-PcMenuItem 'Tp after' { 1 } -After 'Pack…'",
        "Add-PcCommand tp2 { 1 }",
        'Remove-PcKey F5',
      ])
      expect(await test(d)).toMatchObject({ Problems: [], MenuItems: ['Tp after'], Commands: ['tp2'], Keys: [] })
    }, 30000)

    it('reports problems with their lines', async () => {
      const bad = makePlugin(tp, 'Bad', {}, ['Set-PcKey Ctrl+Banana copy', "throw 'boom'", 'function Get-TpOk { 1 }'])
      const r = await test(bad)
      expect(r.Status).toBe('ok')
      expect(r.Problems).toEqual([expect.stringMatching(/Ctrl\+Banana.*\(line 1\)/), expect.stringMatching(/boom \(line 2\)/)])
      const exits = makePlugin(tp, 'Exits', {}, ['function Get-TpOk { 1 }', 'exit'])
      expect((await test(exits)).Problems).toEqual([expect.stringMatching(/'exit'.*not loaded/)])
    }, 30000)

    it('reports a plugin the app would skip', async () => {
      const api = makePlugin(tp, 'Api2', { ApiVersion: '2.0' }, ['function Get-TpOk { 1 }'])
      expect(await test(api)).toMatchObject({ Status: 'skipped', Problems: [expect.stringMatching(/plugin API 2/)] })
      const web = makePlugin(tp, 'Web', {}, ['function Get-TpOk { 1 }'])
      writeFileSync(join(web, 'entry.ps1:Zone.Identifier'), '[ZoneTransfer]\r\nZoneId=3\r\n')
      expect(await test(web)).toMatchObject({ Status: 'skipped', Problems: [expect.stringMatching(/Unblock-File/)] })
      expect(await evaluate(`try { Test-PcPlugin ${q(join(tp, 'nope'))} } catch { $_.Exception.Message }`)).toMatch(/not found/)
    }, 30000)

    it('does not wait for an overwrite question while loading', async () => {
      const files = join(tp, 'ow')
      mkdirSync(join(files, 'dst'), { recursive: true })
      writeFileSync(join(files, 'a.txt'), 'new')
      writeFileSync(join(files, 'dst', 'a.txt'), 'old')
      const d = makePlugin(tp, 'Overwrites', {}, [`Copy-PcItem -LiteralPath ${q(join(files, 'a.txt'))} -Destination ${q(join(files, 'dst'))}`])
      expect((await test(d)).Problems).toEqual([expect.stringMatching(/'overwrite'/)])
      expect(readFileSync(join(files, 'dst', 'a.txt'), 'utf8')).toBe('old')
    }, 30000)

    it('stops on Ctrl+C', async () => {
      const d = makePlugin(tp, 'Sleeps', {}, ['Start-Sleep -Seconds 120'])
      const run = s.request('run', { kind: 'typed', script: `Test-PcPlugin ${q(d)} | Out-Null` })
      await new Promise((r) => setTimeout(r, 2000))
      s.write('\x03')
      expect((await run)?.success).toBe(false)
    }, 30000)

    it('reports a column the app would refuse', async () => {
      const d = makePlugin(tp, 'BadColumn', {}, ["Register-PcColumn -Name ' ' -Provider FileSystem -Value { 1 }"])
      expect(await test(d)).toMatchObject({ Problems: [expect.stringMatching(/-Name is empty/)], Columns: [] })
    }, 30000)

    it('warns that a plugin\'s assemblies stay loaded in the session', async () => {
      const d = makePlugin(tp, 'WithAssembly', { Assemblies: 'TpAsm.dll' }, ['function Get-TpOk { [TpAsm]::new() }'])
      await evaluate(`Add-Type -TypeDefinition 'public class TpAsm {}' -OutputAssembly ${q(join(d, 'TpAsm.dll'))}; 'ok'`)
      const warned = await evaluate(`$w = $null; Test-PcPlugin ${q(d)} -WarningVariable w 3>$null | Out-Null; $w -join '|'`)
      expect(warned).toMatch(/TpAsm\.dll.*stay loaded/)
    }, 30000)

    it('reports events sent while loading', async () => {
      let opened = false
      const on = (e: BridgeEvent): void => void (e.t === 'newSession' && (opened = true))
      s.on('event', on)
      try {
        const d = makePlugin(tp, 'Opens', {}, ["New-PcSession 'Get-Date'"])
        expect((await test(d)).Problems).toEqual([expect.stringMatching(/newSession.*\(line 1\)|newSession.*function/)])
        await new Promise((r) => setTimeout(r, 1000))
        expect(opened).toBe(false)
      } finally {
        s.off('event', on)
      }
    }, 30000)
  })

  describe('list actions', () => {
    it('Show-PcList sends its actions', async () => {
      const ev = waitFor(s, 'list')
      await s.request('run', {
        kind: 'silent',
        script: "Show-PcList 'a','b' -Actions @{Key='Del';Title='Recycle';Command={ 'x' };Drop=$true}, @{Key='Ctrl+K';Title='Keep';Command='selectAll'}",
      })
      expect((await ev).actions).toEqual([
        { chord: 'Del', title: 'Recycle', script: " 'x' ", drop: true },
        { chord: 'Ctrl+K', title: 'Keep', action: 'selectAll', drop: false },
      ])
      const none = waitFor(s, 'list')
      await s.request('run', { kind: 'silent', script: "Show-PcList 'a'" })
      expect((await none).actions).toBeUndefined()
    }, 30000)

    it('refuses bad actions', async () => {
      const err = (actions: string): Promise<string> => evaluate(`try { Show-PcList 1 -Actions ${actions}; 'none' } catch { $_.Exception.Message }`)
      expect(await err("@{Title='T';Command={1}}")).toMatch(/Key/)
      expect(await err("@{Key='Ctrl+Nope';Title='T';Command={1}}")).toMatch(/not a key/)
      expect(await err("@{Key='Esc';Title='T';Command={1}}")).toMatch(/used by the list/)
      expect(await err("@{Key='ctrl+enter';Title='T';Command={1}}")).toMatch(/used by the list/)
      expect(await err("@{Key='F2';Command={1}}")).toMatch(/Title/)
      expect(await err("@{Key='F2';Title='T'}")).toMatch(/Command/)
      expect(await err("@{Key='Del';Title='A';Command={1}}, @{Key='del';Title='B';Command={2}}")).toMatch(/twice/)
    }, 30000)
  })

  describe('terminal tabs', () => {
    it('New-PcSession sends the command, title and folder', async () => {
      let ev = waitFor(s, 'newSession')
      await s.request('run', { kind: 'silent', script: `New-PcSession -Command 'Get-Date' -Title 'Clock' -Path ${q(root)}` })
      expect(await ev).toEqual({ t: 'newSession', command: 'Get-Date', title: 'Clock', cwd: root })
      ev = waitFor(s, 'newSession')
      await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(root)}; New-PcSession 'Get-Date'` })
      expect(await ev).toEqual({ t: 'newSession', command: 'Get-Date', title: '', cwd: root })
      expect(await evaluate("try { New-PcSession -Command ' ' } catch { $_.Exception.Message }")).toMatch(/Command/)
    }, 30000)

    it('Show-PcViewer sends text (pipeline lines joined) or a file to the viewer', async () => {
      let ev = waitFor(s, 'view')
      await s.request('run', { kind: 'silent', script: "\"a`r`nb\", 'c' | Show-PcViewer -Title 'x.json' -Window" })
      expect(await ev).toEqual({ t: 'view', text: 'a\nb\nc', title: 'x.json', language: null, truncated: false, window: true })
      ev = waitFor(s, 'view')
      await s.request('run', { kind: 'silent', script: "Show-PcViewer -Text 'd' -Language Diff" })
      expect(await ev).toEqual({ t: 'view', text: 'd', title: 'Text', language: 'diff', truncated: false, window: false })
      const file = join(root, 'view [1].txt')
      writeFileSync(file, 'hello')
      ev = waitFor(s, 'view')
      await s.request('run', { kind: 'silent', script: `Show-PcViewer -LiteralPath ${q(file)}` })
      expect(await ev).toEqual({ t: 'view', path: file, provider: 'FileSystem', size: 5, window: false })
      ev = waitFor(s, 'view')
      await s.request('run', { kind: 'silent', script: 'Show-PcViewer -LiteralPath HKCU:\\Software' })
      expect(await ev).toEqual({ t: 'view', path: 'HKCU:\\Software', provider: 'Registry', size: 0, window: false })
      expect(await evaluate("try { Show-PcViewer 'x' -Language 'no good' } catch { $_.FullyQualifiedErrorId }")).toMatch(/^PcViewerLanguage/)
      expect(await evaluate(`try { Show-PcViewer -LiteralPath ${q(root)} } catch { $_.Exception.Message }`)).toMatch(/is a folder/)
    }, 30000)

    it('types the start command after hello', async () => {
      const out = join(root, 'start-command.txt')
      const command = `Set-Content -LiteralPath ${q(out)} -Value 'it''s'; 'two' | Add-Content -LiteralPath ${q(out)}`
      const t = new PwshSession({ bridgeDir, cwd: root, cols: 100, rows: 20, startCommand: command })
      try {
        const prompts: string[] = []
        t.on('event', (e: BridgeEvent) => e.t === 'prompt' && prompts.push(e.location))
        await t.start()
        for (let i = 0; i < 300 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 100))
        for (let i = 0; i < 50 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 100))
        expect(readFileSync(out, 'utf8').split(/\r?\n/).filter(Boolean)).toEqual(["it's", 'two'])
        const hist = join(root, 'start-history.txt')
        await t.request('run', { kind: 'silent', script: `(Get-History -Count 1).CommandLine | Set-Content -LiteralPath ${q(hist)}` })
        expect(readFileSync(hist, 'utf8').trim()).toBe(command)
      } finally {
        t.dispose()
      }
    }, 60000)
  })

  describe('dialogs', () => {
    let dlgDir: string
    /** Runs Show-PcDialog (silently) and resolves with the dialog event it sends. */
    async function show(script: string): Promise<DialogEvent> {
      const ev = waitFor(s, 'dialog')
      await s.request('run', { kind: 'silent', script })
      return ev
    }
    const fieldsAB = "@{Name='A'},@{Name='Suffix';Default='!'}"

    beforeAll(async () => {
      dlgDir = makePlugin(userDir, 'Dlg', {}, [
        // Used by previews and commands: they run in the pool, which loads the plugin too.
        "function Get-PcDlgRows($Values, $Items) { foreach ($i in $Items) { [pscustomobject]@{ Old = \"$i\"; New = \"$i\".ToUpper() + $Values.Suffix } } }",
      ])
      await reload()
      // The pool is replaced in the background: wait until it has the plugin's function.
      for (let i = 0; i < 100; i++) {
        const d = await show(`Show-PcDialog -Title W -Fields @{Name='A'} -Preview { Get-Command Get-PcDlgRows } -Command { 'x' }`)
        try {
          await s.request('dialogPreview', { dialog: d.id, values: { A: '' } })
          await s.request('dialogClose', { dialog: d.id })
          break
        } catch {
          await s.request('dialogClose', { dialog: d.id })
          await new Promise((r) => setTimeout(r, 100))
        }
      }
    }, 60000)

    afterAll(async () => {
      rmSync(dlgDir, { recursive: true, force: true })
      await reload()
    })

    it('sends the form and returns at once', async () => {
      const d = await show(
        "Show-PcDialog -Title 'T' -Fields @{Name='A'},@{Name='B';Type='bool';Default=$true},@{Name='C';Type='Choice';Options='x','y'},@{Name='N';Type='number';Min=1;Max=9;Default=3},@{Name='P';Type='Path';Folder=$true;Label='&Folder'},@{Name='M';Type='Multiline'} -Command { 'x' } -Items 'one'",
      )
      expect(d).toMatchObject({ title: 'T', preview: false, job: false, ok: 'OK' })
      expect(d.id).toMatch(/\S/)
      expect(d.fields).toEqual([
        { name: 'A', label: 'A', type: 'text', default: '' },
        { name: 'B', label: 'B', type: 'bool', default: true },
        { name: 'C', label: 'C', type: 'choice', default: 'x', options: ['x', 'y'] },
        { name: 'N', label: 'N', type: 'number', default: 3, min: 1, max: 9 },
        { name: 'P', label: '&Folder', type: 'path', default: '', folder: true },
        { name: 'M', label: 'M', type: 'multiline', default: '' },
      ])
      const job = await show(`Show-PcDialog -Title J -Fields @{Name='A'} -Preview { 1 } -Command { 'x' } -Job -OkLabel 'Rename'`)
      expect(job).toMatchObject({ preview: true, job: true, ok: 'Rename' })
      await s.request('dialogClose', { dialog: d.id })
      await s.request('dialogClose', { dialog: job.id })
    }, 30000)

    it('refuses bad fields', async () => {
      const err = (fields: string): Promise<string> =>
        evaluate(`try { Show-PcDialog -Title T -Fields ${fields} -Command { 'x' }; 'none' } catch { $_.Exception.Message }`)
      expect(await err("@{Label='x'}")).toMatch(/Name/)
      expect(await err("@{Name='A'},@{Name='a'}")).toMatch(/'a'.*twice|twice.*'a'/i)
      expect(await err("@{Name='A';Type='Slider'}")).toMatch(/'A'.*Slider|Slider.*'A'/)
      expect(await err("@{Name='A';Type='Choice'}")).toMatch(/'A'.*Options/)
    }, 30000)

    it('previews in the pool with plugin functions, values and items', async () => {
      const d = await show(`Show-PcDialog -Title P -Fields ${fieldsAB} -Preview { param($Values, $Items) Get-PcDlgRows $Values $Items } -Command { 'x' } -Items 'ab','cd'`)
      try {
        expect(await s.request('dialogPreview', { dialog: d.id, values: { A: '', Suffix: '?' } })).toEqual({
          columns: ['Old', 'New'],
          rows: [
            ['ab', 'AB?'],
            ['cd', 'CD?'],
          ],
          more: false,
        })
        // The main session's variables are not there: only the plugin's functions and the parameters.
        const strings = await show(`$global:pcDlgSecret = 'main'; Show-PcDialog -Title S -Fields @{Name='A'} -Preview { param($Values) "v=$($Values.a)"; "secret=$global:pcDlgSecret"; $Values.GetType().Name } -Command { 'x' }`)
        expect(await s.request('dialogPreview', { dialog: strings.id, values: { A: 'z' } })).toEqual({ columns: ['Value'], rows: [['v=z'], ['secret='], ['Hashtable']], more: false })
        const many = await show(`Show-PcDialog -Title M -Fields @{Name='A'} -Preview { 1..1250 } -Command { 'x' }`)
        const r = await s.request('dialogPreview', { dialog: many.id, values: { A: '' } })
        expect(r.rows).toHaveLength(1000)
        expect(r.more).toBe(true)
        const bad = await show(`Show-PcDialog -Title B -Fields @{Name='A'} -Preview { throw 'no preview here' } -Command { 'x' }`)
        await expect(s.request('dialogPreview', { dialog: bad.id, values: { A: '' } })).rejects.toThrow(/no preview here/)
        for (const x of [strings, many, bad]) await s.request('dialogClose', { dialog: x.id })
      } finally {
        await s.request('dialogClose', { dialog: d.id })
      }
    }, 60000)

    it('types the command on OK, with the values typed per field', async () => {
      const out = join(root, 'dlg-ok.txt')
      const d = await show(
        `Show-PcDialog -Title O -Fields @{Name='A'},@{Name='B';Type='Bool'},@{Name='N';Type='Number'} -Command { param($Values, $Items, $AsJob) "Set-Content -LiteralPath ${q(out)} -Value '$($Values.A) $($Values.B.GetType().Name) $($Values.N.GetType().Name) $AsJob'" } -Job`,
      )
      const reply = await s.request('dialogOk', { dialog: d.id, values: { A: 'hello', B: true, N: 2 }, asJob: true })
      expect(reply?.success).toBe(true)
      expect(readFileSync(out, 'utf8').trim()).toBe('hello Boolean Double True')
      expect(await evaluate('(Get-History -Count 1).CommandLine')).toContain('Set-Content -LiteralPath')
      await expect(s.request('dialogPreview', { dialog: d.id, values: { A: '' } })).rejects.toThrow(/no dialog/i)
      const empty = await show(`Show-PcDialog -Title E -Fields @{Name='A'} -Command { }`)
      await expect(s.request('dialogOk', { dialog: empty.id, values: { A: '' } })).rejects.toThrow(/empty/)
    }, 60000)

    it('sends inline fields and insert menus, and refuses them where they do not fit (API 1.5)', async () => {
      const d = await show(
        "Show-PcDialog -Title I -Fields @{Name='A';Insert='[N]',@{Text='[C]';Label='Counter'}},@{Name='B';Type='Number';Inline=$true},@{Name='M';Type='Multiline';Insert=@{Text='x'}} -Command { 'x' }",
      )
      expect(d.fields).toEqual([
        { name: 'A', label: 'A', type: 'text', default: '', insert: [{ text: '[N]', label: '[N]' }, { text: '[C]', label: 'Counter' }] },
        { name: 'B', label: 'B', type: 'number', default: 0, inline: true },
        { name: 'M', label: 'M', type: 'multiline', default: '', insert: [{ text: 'x', label: 'x' }] },
      ])
      await s.request('dialogClose', { dialog: d.id })
      const err = (fields: string): Promise<string> =>
        evaluate(`try { Show-PcDialog -Title T -Fields ${fields} -Command { 'x' }; 'none' } catch { $_.Exception.Message }`)
      expect(await err("@{Name='A';Inline=$true}")).toMatch(/'A'.*first field/)
      expect(await err("@{Name='A'},@{Name='N';Type='Number';Insert='x'}")).toMatch(/'N'.*Insert/)
      expect(await err("@{Name='A';Insert=@{Label='no text'}}")).toMatch(/'A'.*no Text/)
    }, 30000)

    it('sends preview row states from PcState, which is no column (API 1.5)', async () => {
      const d = await show(
        "Show-PcDialog -Title S -Fields @{Name='A'} -Preview { [pscustomobject]@{ N = 'a'; PcState = 'error' }; [pscustomobject]@{ N = 'b'; PcState = 'Changed' }; [pscustomobject]@{ N = 'c'; PcState = 'odd' }; [pscustomobject]@{ N = 'd' } } -Command { 'x' }",
      )
      const plain = await show("Show-PcDialog -Title P -Fields @{Name='A'} -Preview { @{ N = 'a' } } -Command { 'x' }")
      const keyed = await show("Show-PcDialog -Title K -Fields @{Name='A'} -Preview { [ordered]@{ N = 'a'; PcState = 'muted' } } -Command { 'x' }")
      try {
        expect(await s.request('dialogPreview', { dialog: d.id, values: { A: '' } })).toEqual({
          columns: ['N'],
          rows: [['a'], ['b'], ['c'], ['d']],
          more: false,
          states: ['error', 'changed', null, null],
        })
        // No row has a state: none sent.
        expect(await s.request('dialogPreview', { dialog: plain.id, values: { A: '' } })).toEqual({ columns: ['N'], rows: [['a']], more: false })
        expect(await s.request('dialogPreview', { dialog: keyed.id, values: { A: '' } })).toEqual({ columns: ['N'], rows: [['a']], more: false, states: ['muted'] })
      } finally {
        for (const x of [d, plain, keyed]) await s.request('dialogClose', { dialog: x.id })
      }
    }, 30000)

    it('shapes preview rows in the pool, where script properties can run', async () => {
      const d = await show(
        // Ran: the thread that ran the preview; Read: the thread that read the script property for the cell.
        `Show-PcDialog -Title SP -Fields @{Name='A'} -Preview { [pscustomobject]@{ N = 'ab'; Ran = [Threading.Thread]::CurrentThread.ManagedThreadId } | Add-Member -MemberType ScriptProperty -Name Read -Value { [Threading.Thread]::CurrentThread.ManagedThreadId } -PassThru } -Command { 'x' }`,
      )
      try {
        const p = await s.request('dialogPreview', { dialog: d.id, values: { A: '' } })
        expect(p.columns).toEqual(['N', 'Ran', 'Read'])
        expect(p.rows[0][2]).toBe(p.rows[0][1])
      } finally {
        await s.request('dialogClose', { dialog: d.id })
      }
    }, 30000)

    it('replies to a denied OK with the command, so the app can offer to retry it as administrator', async () => {
      const d = await show(`Show-PcDialog -Title D -Fields @{Name='A'} -Command { "throw [UnauthorizedAccessException]::new('pcdlg denied')" }`)
      const reply = await s.request('dialogOk', { dialog: d.id, values: { A: '' } })
      expect(reply).toMatchObject({ success: false, denied: true, command: "throw [UnauthorizedAccessException]::new('pcdlg denied')" })
    }, 30000)

    it('forgets a closed dialog', async () => {
      const d = await show(`Show-PcDialog -Title C -Fields @{Name='A'} -Preview { 1 } -Command { 'x' }`)
      await s.request('dialogClose', { dialog: d.id })
      await expect(s.request('dialogPreview', { dialog: d.id, values: { A: '' } })).rejects.toThrow(/no dialog/i)
    }, 30000)
  })
})

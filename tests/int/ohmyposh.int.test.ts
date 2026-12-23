// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped OhMyPosh plugin: off by default, the install, on, off, reload, and
// fresh prompts after the app's own cd and commands. Oh My Posh and winget are stand-ins (.cmd files on PATH), so
// neither has to be installed; the fake prompt keeps its text until its state is reset, as streaming mode does.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import type { BridgeEvent, DialogEvent, DialogPreview, PcKeysDef } from '../../src/shared/protocol'
import { PwshSession } from '../session'
import { bridgeDir, testsDir, waitFor } from './helpers'

const FAKE_OMP = `@echo off
echo %*>>"%~dp0omp.log"
if "%1"=="init" echo $global:FakeTheme = "%~nx4"; . '%~dp0omp-init.ps1'
`
// What matters of the real init script: a module that does nothing when loaded twice, takes the status from the NVS
// variable, and returns its last prompt while its state is RUNNING.
const FAKE_INIT = `
if (Get-Module oh-my-posh-core) { return }
New-Module -Name oh-my-posh-core -ScriptBlock {
    $script:Previous = $function:prompt
    $script:Theme = $global:FakeTheme
    if (-not $global:FakeNoState) { $global:_ompStreamingState = [hashtable]::Synchronized(@{ State = 'NEW'; Prompt = '' }) }
    $prompt = {
        $ok = if ($global:NVS_ORIGINAL_LASTEXECUTIONSTATUS -is [bool]) { $global:NVS_ORIGINAL_LASTEXECUTIONSTATUS } else { 'unknown' }
        $s = $global:_ompStreamingState
        if ($s -and $s.State -ne 'NEW') { return $s.Prompt }
        $text = "<OMP $script:Theme|$(Split-Path -Leaf $PWD)|$env:PWSHCMD_DRIVE|sel=$env:PWSHCMD_SEL_COUNT|to=$env:PWSHCMD_TARGET|ok=$ok> "
        if ($s) { $s.Prompt = $text; $s.State = 'RUNNING' }
        $text
    }
    $function:prompt = $prompt
    function Enable-PoshStreaming { }
    $ExecutionContext.SessionState.Module.OnRemove += { $function:prompt = $script:Previous; Remove-Variable _ompStreamingState -Scope Global -ErrorAction Ignore }
    Export-ModuleMember -Function prompt, Enable-PoshStreaming
} | Import-Module -Global
`
const FAKE_WINGET = `@echo off
echo %*>>"%~dp0winget.log"
if exist "%~dp0fail" exit /b 1
copy /y "%~dp0..\\parts\\*" "%~dp0" >nul
`

describe('OhMyPosh (shipped)', () => {
  let root = ''
  let tools = ''
  let user = ''
  let shipped = ''
  let pwsh = ''
  let s: PwshSession
  let out = ''
  let n = 0
  const oldPath = process.env.PATH
  const setting = (): string => readFileSync(join(user, 'ohmyposh.psd1'), 'utf8')
  /** The plugin's own starts: a developer's $PROFILE, which sessions load, may run Oh My Posh too. */
  const inits = (): number => (existsSync(join(tools, 'omp.log')) ? readFileSync(join(tools, 'omp.log'), 'utf8').split('\n').filter((l) => l.startsWith('init') && l.includes(root)).length : 0)

  async function open(): Promise<{ session: PwshSession; def: PcKeysDef }> {
    const session = new PwshSession({ bridgeDir, cwd: root, cols: 200, rows: 30, shell: pwsh, keysPath: join(user, 'keys.ps1'), shippedPluginsPath: shipped })
    const hello = waitFor(session, 'hello', 30000)
    const keys = waitFor(session, 'keys', 30000)
    const prompt = waitFor(session, 'prompt', 30000)
    await session.start()
    await hello
    const { def } = await keys
    await prompt
    return { session, def }
  }
  async function evaluate(expr: string, on = s): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await on.request('run', { kind: 'silent', script: `$(${expr}) | Out-String -Width 500 | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }
  const typed = (script: string): Promise<{ success: boolean } | undefined> => s.request('run', { kind: 'typed', script }) as Promise<{ success: boolean } | undefined>
  async function dialog(): Promise<DialogEvent> {
    const d = waitFor(s, 'dialog')
    await s.request('run', { kind: 'silent', script: 'Show-OhMyPoshDialog' })
    return d
  }
  /** The last fake prompt the terminal drew. */
  const lastPrompt = async (): Promise<string> => {
    await new Promise((r) => setTimeout(r, 300))
    // eslint-disable-next-line no-control-regex
    return out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').match(/<OMP [^>]*>/g)?.at(-1) ?? ''
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-omp-')))
    tools = join(root, 'tools')
    user = join(root, 'user')
    shipped = join(root, 'shipped')
    for (const d of [tools, user, join(root, 'parts'), join(root, 'one'), join(root, 'two')]) mkdirSync(d, { recursive: true })
    cpSync(resolve(testsDir, '../resources/plugins/OhMyPosh'), join(shipped, 'OhMyPosh'), { recursive: true })
    writeFileSync(join(root, 'parts', 'oh-my-posh.cmd'), FAKE_OMP.replaceAll('\n', '\r\n'))
    writeFileSync(join(root, 'parts', 'omp-init.ps1'), FAKE_INIT)
    writeFileSync(join(tools, 'winget.cmd'), FAKE_WINGET.replaceAll('\n', '\r\n'))
    // The stand-ins instead of a real Oh My Posh or winget: leave out every PATH folder that has one.
    pwsh = execFileSync('where.exe', ['pwsh.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0]
    const real = (d: string): boolean => /\\WindowsApps\\?$/i.test(d) || ['oh-my-posh.exe', 'winget.exe'].some((f) => existsSync(join(d, f)))
    process.env.PATH = [tools, ...(oldPath ?? '').split(';').filter((d) => d && !real(d))].join(';')
    const o = await open()
    s = o.session
    s.on('data', (d: string) => (out += d))
    expect(o.def.errors).toEqual([])
    for (const name of ['ohmyposh', 'ohmyposh-off', 'ohmyposh-edit']) expect(o.def.commands.map((c) => c.name)).toContain(name)
    // No Oh My Posh in winget's folders either, and a prompt to come back to.
    await evaluate(`$env:LOCALAPPDATA = ${q(join(root, 'local'))}; if (Get-Module oh-my-posh-core) { Remove-Module oh-my-posh-core -Force }; function global:prompt { 'MINE> ' }`)
  }, 60000)

  afterAll(() => {
    s?.dispose()
    process.env.PATH = oldPath
  })

  it('does nothing until it is turned on', async () => {
    expect(await evaluate('[bool]$OhMyPoshState')).toBe('False')
    expect(existsSync(join(user, 'ohmyposh.psd1'))).toBe(false)
    expect(existsSync(join(tools, 'omp.log'))).toBe(false)
  })

  it('finds the program where winget puts it', async () => {
    expect(await evaluate('Find-OhMyPosh')).toBe('')
    for (const dir of ['Programs\\oh-my-posh\\bin', 'Microsoft\\WindowsApps']) {
      const exe = join(root, 'local', dir, 'oh-my-posh.exe')
      mkdirSync(join(exe, '..'), { recursive: true })
      writeFileSync(exe, '')
      expect(await evaluate('Find-OhMyPosh')).toBe(exe)
    }
    rmSync(join(root, 'local'), { recursive: true })
  })

  it('asks to install it, and saves nothing when the install fails', async () => {
    const d = await dialog()
    expect(d).toMatchObject({ title: 'Oh My Posh is not installed. Install it?', ok: 'Install' })
    const values = { Theme: 'pwshCommander', File: '', Font: false }
    const line = 'winget install JanDeDobbeleer.OhMyPosh --source winget; Enable-OhMyPosh'
    const p = (await s.request('dialogPreview', { dialog: d.id, values })) as DialogPreview
    expect(p.rows).toEqual([[line]])
    // The dialog has the Font field only without a Nerd Font, which depends on the machine.
    expect(await evaluate("Get-OhMyPoshCommand @{ Theme = 'pwshCommander'; Font = $true }")).toBe(`${line} && oh-my-posh font install CascadiaCode`)
    await expect(s.request('dialogOk', { dialog: d.id, values: { ...values, Theme: 'Theme file' } })).rejects.toThrow(/Choose a theme file/)

    writeFileSync(join(tools, 'fail'), '')
    expect(((await s.request('dialogOk', { dialog: d.id, values })) as { success: boolean }).success).toBe(false)
    expect(existsSync(join(user, 'ohmyposh.psd1'))).toBe(false)
    expect(await evaluate('prompt')).toBe('MINE>')
    rmSync(join(tools, 'fail'))
  })

  it('installs with winget and turns the prompt on', async () => {
    const d = await dialog()
    expect(((await s.request('dialogOk', { dialog: d.id, values: { Theme: 'pwshCommander', File: '' } })) as { success: boolean }).success).toBe(true)
    expect(readFileSync(join(tools, 'winget.log'), 'utf8').trim().split(/\r?\n/).at(-1)).toBe('install JanDeDobbeleer.OhMyPosh --source winget')
    expect(setting()).toMatch(/Enabled = \$true/)
    expect(setting()).toMatch(/Theme {3}= ''/)
    expect(await lastPrompt()).toContain('<OMP pwshCommander.omp.json|')
    // Installed now: the dialog only asks for the theme.
    expect(await dialog()).toMatchObject({ title: 'Oh My Posh prompt', ok: 'Turn on' })
  })

  it('draws a fresh prompt after the app’s cd and after typed commands, with the status of the last one', async () => {
    await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(join(root, 'one'))}` })
    expect(await lastPrompt()).toMatch(/\|one\|[A-Z]\|/)
    await typed(`Set-Location -LiteralPath ${q(join(root, 'two'))}`)
    expect(await lastPrompt()).toMatch(/\|two\|.*ok=True/)
    expect((await typed(`Get-Item -LiteralPath ${q(join(root, 'nope'))}`))?.success).toBe(false)
    expect(await lastPrompt()).toMatch(/\|two\|.*ok=False/)
    await s.request('run', { kind: 'silent', script: 'Set-Location HKCU:\\Software' })
    expect(await lastPrompt()).toContain('|Software|HKCU|')
    expect(await evaluate('Test-Path variable:global:NVS_ORIGINAL_LASTEXECUTIONSTATUS')).toBe('False')
    await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(root)}` })
  })

  it('passes the selection count (2 and up) and the target folder to the theme', async () => {
    const snap = (selected: string[]): object => ({ dir: root, provider: 'FileSystem', selected: selected.map((x) => join(root, x)), cursor: join(root, 'one') })
    const other = { dir: join(root, 'two'), provider: 'FileSystem', selected: [], cursor: null }
    const select = async (selected: string[]): Promise<void> => {
      s.setSelection(snap(selected) as never, other)
      await typed('$null = 1')
    }
    await select(['one', 'two', 'tools'])
    expect(await lastPrompt()).toContain(`|sel=3|to=${join(root, 'two')}|`)
    await select([])
    expect(await lastPrompt()).toContain('|sel=|')
  })

  it('switches themes, and a reload starts it again only when the theme changed', async () => {
    const theme = join(root, "my 'own'.json")
    writeFileSync(theme, '{}')
    expect((await typed(`Enable-OhMyPosh -Theme ${q(join(root, 'none.json'))}`))?.success).toBe(false)
    expect(setting()).toMatch(/Theme {3}= ''/)
    await typed(`Enable-OhMyPosh -Theme ${q(theme)}`)
    expect(setting()).toContain("my ''own''.json")
    expect(await lastPrompt()).toContain("<OMP my 'own'.json|")

    const reload = async (): Promise<PcKeysDef> => {
      const keys = waitFor(s, 'keys')
      await s.request('run', { kind: 'silent', script: '. $__pcLoadKeys' })
      return (await keys).def
    }
    const before = inits()
    expect((await reload()).errors).toEqual([])
    expect(inits()).toBe(before)
    utimesSync(theme, new Date(), new Date(Date.now() + 60000))
    expect((await reload()).errors).toEqual([])
    expect(inits()).toBe(before + 1)
  })

  it('edits a copy of the shipped theme next to keys.ps1', async () => {
    await typed('Enable-OhMyPosh')
    await typed('Edit-OhMyPoshTheme -NoOpen')
    const copy = join(user, 'pwshCommander.omp.json')
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(join(shipped, 'OhMyPosh', 'pwshCommander.omp.json'), 'utf8'))
    expect(setting()).toContain(copy)
    expect(await evaluate('$OhMyPoshState.Stamp')).toContain(copy)
  })

  it('starts in a new session (once: not in the listing runspaces), and turns off in both places', async () => {
    const before = inits()
    const { session, def } = await open()
    try {
      expect(def.errors).toEqual([])
      expect(await evaluate('[bool]$OhMyPoshState', session)).toBe('True')
      await session.request('list', { path: root })
      // Nor in the administrator helper, which loads the plugins too (started without a UAC prompt here).
      process.env.PWSHCMD_ADMIN_NOELEVATE = '1'
      expect(await evaluate("$env:PWSHCMD_ADMIN_NOELEVATE = '1'; Invoke-PcAdmin { \"$([bool](Get-Command Enable-OhMyPosh)) $([bool]$OhMyPoshState)\" }", session)).toBe('True False')
      expect(inits()).toBe(before + 1)

      await typed('Disable-OhMyPosh')
      expect(setting()).toMatch(/Enabled = \$false/)
      expect(await evaluate('prompt')).toBe('MINE>')
      expect(await evaluate('"$([bool](Get-Module oh-my-posh-core)) $env:PWSHCMD_DRIVE$env:PWSHCMD_TARGET$env:PWSHCMD_SEL_COUNT|"')).toBe('False |')
      // The other tab follows when its plugins reload.
      await session.request('run', { kind: 'silent', script: '. $__pcLoadKeys' })
      expect(await evaluate('[bool]$OhMyPoshState', session)).toBe('False')
    } finally {
      session.dispose()
    }
  }, 60000)

  it('leaves a prompt the user set meanwhile alone', async () => {
    await typed('Enable-OhMyPosh')
    await evaluate("function global:prompt { 'LATER> ' }")
    await typed('Disable-OhMyPosh')
    expect(await evaluate('prompt')).toBe('LATER>')
  })

  it('turns streaming off when Oh My Posh keeps no state it can reset', async () => {
    await evaluate('$global:FakeNoState = $true')
    await typed('Enable-OhMyPosh')
    expect(await evaluate('$env:POSH_DISABLE_STREAMING')).toBe('1')
    await s.request('run', { kind: 'silent', script: `Set-Location -LiteralPath ${q(join(root, 'one'))}` })
    expect(await lastPrompt()).toContain('|one|')
    await typed('Disable-OhMyPosh')
    expect(await evaluate('Test-Path Env:POSH_DISABLE_STREAMING')).toBe('False')
  })

  it('keeps the normal prompt and says so when Oh My Posh is gone', async () => {
    await typed('Enable-OhMyPosh')
    rmSync(join(tools, 'oh-my-posh.cmd'))
    let text = ''
    const session = new PwshSession({ bridgeDir, cwd: root, cols: 200, rows: 30, shell: pwsh, keysPath: join(user, 'keys.ps1'), shippedPluginsPath: shipped })
    session.on('data', (d: string) => (text += d))
    try {
      // The real one, where winget put it, must not be found.
      const local = process.env.LOCALAPPDATA
      process.env.LOCALAPPDATA = join(root, 'local')
      const keys = waitFor(session, 'keys', 30000)
      await session.start().finally(() => (process.env.LOCALAPPDATA = local))
      expect((await keys).def.errors).toEqual([])
      await waitFor(session, 'prompt' satisfies BridgeEvent['t'], 30000).catch(() => undefined)
      expect(text).toContain('Oh My Posh is not installed')
      expect(await evaluate('[bool]$OhMyPoshState', session)).toBe('False')
    } finally {
      session.dispose()
    }
  }, 60000)
})

// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the session protocol and both lanes: hello, listings, cd, typed commands, the prompt row, errors and the pipe, a second session, the documented API.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PwshSession } from '../session'
import { q } from '../../src/renderer/src/lib/ps'
import { bridgeDir, testsDir, waitFor } from './helpers'
import { dir, mainPid, out, s, startHello, startupColors, useBridgeSession } from './bridgeSession'
import type { BridgeEvent } from '../../src/shared/protocol'

describe('PwshSession + bridge', () => {
  useBridgeSession()

  it('sends the regional date format in its hello', () => {
    const f = startHello.dateFormat
    expect(f?.date).toBeTruthy()
    expect(f?.time).toBeTruthy()
    expect(f?.months).toHaveLength(12)
    expect(f?.days).toHaveLength(7)
  })

  it('lists a directory through Get-ChildItem in the background lane', async () => {
    const l = await s.request('list', { path: dir })
    expect(l.provider).toBe('FileSystem')
    expect(l.path).toBe(dir)
    expect(l.parent).toBe(dirname(dir))
    const names = l.items.map((i) => i.n).sort()
    expect(names).toEqual(['a.txt', "it's.txt", 'sub'])
    expect(l.items.find((i) => i.n === 'sub')?.d).toBe(true)
    expect(l.items.find((i) => i.n === 'a.txt')?.s).toBe(5)
    // The drive's free and total size, for the panel header.
    expect(l.space?.total).toBeGreaterThan(0)
    expect(l.space!.free).toBeGreaterThanOrEqual(0)
    expect(l.space!.free).toBeLessThanOrEqual(l.space!.total)
    expect(l.space!.used).toBeGreaterThan(0)
    expect(l.space!.used).toBeLessThanOrEqual(l.space!.total)
  })

  it('lists other providers', async () => {
    const l = await s.request('list', { path: 'HKCU:\\Software' })
    expect(l.provider).toBe('Registry')
    expect(l.items.length).toBeGreaterThan(0)
    expect(l.space ?? null).toBeNull()
    // Their items arrive unwrapped (DictionaryEntry, FunctionInfo, AliasInfo).
    expect((await s.request('list', { path: 'Env:\\' })).items.some((i) => i.n.toLowerCase() === 'path')).toBe(true)
    expect((await s.request('list', { path: 'Alias:\\' })).items.some((i) => i.n === 'gci')).toBe(true)
    expect((await s.request('list', { path: 'Function:\\' })).items.length).toBeGreaterThan(0)
  })

  it('browses the network: computers, a server’s shares, then the share through FileSystem', async () => {
    // Registered by importing the bridge module in init.ps1 (main session) and in the listing pool.
    expect((await s.request('run', { kind: 'typed', script: 'Get-PSDrive Network -ErrorAction Stop | Out-Null' }))?.success).toBe(true)
    expect(((await s.request('drives', {})) as { name: string }[]).some((d) => d.name === 'Network')).toBe(true)
    const root = await s.request('list', { path: 'Network:\\' })
    expect(root).toMatchObject({ provider: 'Network', path: 'Network:\\', parent: null })
    // A bare server, as \\server, is its folder on the Network drive.
    const server = await s.request('list', { path: '\\\\localhost' })
    expect(server).toMatchObject({ provider: 'Network', path: 'Network:\\localhost', parent: 'Network:\\' })
    // With a WSL distribution installed, \\wsl.localhost is listed with the distributions as its shares.
    const wsl = await s.request('list', { path: '\\\\wsl.localhost' }).catch(() => null)
    if (wsl && wsl.items.length > 0) {
      expect(wsl.items.every((i) => i.d)).toBe(true)
      expect(root.items.some((i) => i.n === 'wsl.localhost' && i.d)).toBe(true)
    }
    // Below the share: plain UNC paths of the FileSystem provider, the share's parent being its server.
    if (existsSync('\\\\localhost\\C$\\Windows')) {
      const share = await s.request('list', { path: 'Network:\\localhost\\C$' })
      expect(share).toMatchObject({ provider: 'FileSystem', path: '\\\\localhost\\C$', parent: 'Network:\\localhost' })
      expect(share.items.some((i) => i.n === 'Windows' && i.d)).toBe(true)
      // From Network:, a panel's cd to the share lands on the FileSystem provider, not on Network::\server\share.
      let loc = waitFor(s, 'loc')
      await s.request('cd', { path: 'Network:\\localhost' })
      expect((await loc).path).toBe('Network:\\localhost')
      loc = waitFor(s, 'loc')
      await s.request('cd', { path: '\\\\localhost\\C$' })
      expect(await loc).toMatchObject({ path: '\\\\localhost\\C$', provider: 'FileSystem' })
      // Typed there by the user, it stays in the Network provider: reported on the Network drive, listed as UNC.
      loc = waitFor(s, 'loc')
      await s.request('run', { kind: 'typed', script: "Set-Location Network:\\localhost; Set-Location '\\\\localhost\\C$\\Windows'" })
      expect((await loc).path).toMatch(/^Network:\\localhost/)
      const typed = await s.request('list', { path: 'PwshCommander.Bridge\\Network::\\localhost\\C$\\Windows' })
      expect(typed).toMatchObject({ provider: 'FileSystem', path: '\\\\localhost\\C$\\Windows' })
      await s.request('cd', { path: dir })
    }
  }, 60000)

  it('formats a listing with the table view of the items’ format data', async () => {
    expect((await s.request('list', { path: dir })).format).toBeNull() // only when asked for
    const l = await s.request('list', { path: dir, format: true })
    expect(l.format?.view).toBe('children')
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Mode', 'LastWriteTime', 'Length', 'Name'])
    expect(l.format?.columns.map((c) => c.align)).toEqual(['left', 'right', 'right', 'left'])
    const a = l.items.find((i) => i.n === 'a.txt')
    expect(a?.f?.[2]).toBe('5')
    expect(a?.f?.[3]).toBe('a.txt') // plain, without $PSStyle's colors
    expect(a?.f?.[0]).toMatch(/^-a/)
    expect(l.items.find((i) => i.n === 'sub')?.f?.[0]).toMatch(/^d/)
    // $PSStyle's styling stays beside the plain text, SGR sequences only (#197): $PSStyle.FileInfo.Directory.
    // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
    expect(l.items.find((i) => i.n === 'sub')?.fa?.[3]).toMatch(/^\x1b\[[\d;]*msub\x1b\[0m$/)
    expect(a?.fa).toBeUndefined()
    expect(l.items.find((i) => i.n === 'sub')?.f?.[3]).toBe('sub') // folders are colored in the terminal

    // Another provider and type: environment variables (DictionaryEntry → "Dictionary": Name, Value).
    const env = await s.request('list', { path: 'Env:', format: true })
    expect(env.format?.columns.map((c) => c.label)).toEqual(['Name', 'Value'])
    const path = env.items.find((i) => i.n.toLowerCase() === 'path')
    expect(path?.f?.[0].toLowerCase()).toBe('path')
    expect(path?.f?.[1]).toContain(';')
  })

  it('runs a silent cd on the main runspace while at the prompt', async () => {
    const sub = join(dir, 'sub')
    const loc = waitFor(s, 'loc')
    await s.request('cd', { path: sub })
    expect((await loc).path).toBe(sub)
  }, 20000)

  it('answers silent runs that set the drain loop’s former variable names ($r, $redraw, $line, $cursor)', async () => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-drain-')))
    try {
      const run = (name: string, script: string) =>
        s.request('run', { kind: 'silent', script: `$(${script}) | Out-String | Set-Content -LiteralPath ${q(join(tmp, name))}` })
      const read = (name: string) => readFileSync(join(tmp, name), 'utf8').trim()
      // Sent together, so they drain in one wake; each must settle well before the request timeout.
      await Promise.race([
        Promise.all([
          run('r.txt', '$r = 1; $r'),
          run('all.txt', "$r = 'r'; $redraw = 'w'; $line = 'l'; $cursor = 'c'; \"$r $redraw $line $cursor\""),
          run('after.txt', '$r = $null; 2'),
        ]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('a silent run did not settle')), 10000)),
      ])
      expect(read('r.txt')).toBe('1')
      expect(read('all.txt')).toBe('r w l c')
      expect(read('after.txt')).toBe('2')
      // A failing run that set $r still answers with its error.
      await expect(s.request('run', { kind: 'silent', script: "$r = 1; throw 'drain-boom'" })).rejects.toThrow(/drain-boom/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 20000)

  describe('PSReadLine’s prompt row below the buffer', () => {
    // Fails within the test's time with what the terminal shows, so a hang on CI says where it stopped.
    const within = async <T,>(what: string, p: Promise<T>, ms = 8000): Promise<T> => {
      const start = out.length
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          p,
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error(`${what}: no reply in ${ms} ms; terminal since:\n${JSON.stringify(out.slice(start).slice(-3000))}`)), ms)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    // As after the terminal got shorter before PSReadLine noticed: InvokePrompt() and RevertLine() would throw.
    const rowBelowBuffer = () =>
      s.request('run', {
        kind: 'silent',
        script:
          "$t = [Microsoft.PowerShell.PSConsoleReadLine]; $f = [Reflection.BindingFlags]'NonPublic,Static,Instance'; " +
          '$rl = $t.GetField(\'_singleton\', $f).GetValue($null); $t.GetField(\'_initialY\', $f).SetValue($rl, [Console]::BufferHeight + 3)',
      })
    const noRedrawError = () =>
      s.request('run', {
        kind: 'typed',
        script: "if ($Error | Where-Object { \"$_\" -match 'InvokePrompt|RevertLine' }) { throw 'redraw failed' }",
      })

    it('redraws the prompt after a silent request', async () => {
      await within('the silent request', rowBelowBuffer())
      const r = await within('the typed request after it', noRedrawError())
      expect(r?.success).toBe(true)
    }, 20000)

    it('runs a typed request drained in the same wake, before the silent request’s redraw', async () => {
      // Sent together, both are queued before the bridge wakes: the typed one runs RevertLine on the stale row.
      const silent = within('the silent request', rowBelowBuffer())
      const r = await within('the typed request queued behind it', noRedrawError())
      await silent
      expect(r?.success).toBe(true)
    }, 20000)
  })

  it('runs a typed command as if the user typed it, with selection variables', async () => {
    const target = join(dir, 'out.txt')
    s.setSelection(
      { dir, provider: 'FileSystem', selected: [join(dir, 'a.txt'), join(dir, "it's.txt")], cursor: join(dir, 'a.txt') },
      { dir: join(dir, 'sub'), provider: 'FileSystem', selected: [], cursor: null },
    )
    const r = await s.request('run', {
      kind: 'typed',
      script: `($sel.Name -join ';') + '|' + $target | Set-Content -LiteralPath '${target}'`,
    })
    expect(r?.success).toBe(true)
    expect(readFileSync(target, 'utf8').trim()).toBe(`a.txt;it's.txt|${join(dir, 'sub')}`)
    expect(out).toContain('Set-Content') // echoed in the terminal like a typed command
  }, 20000)

  it('copies via the generated command and reports failure status', async () => {
    const ok = await s.request('run', { kind: 'typed', script: `Copy-Item -LiteralPath $selPaths -Destination $target` })
    expect(ok?.success).toBe(true)
    expect(existsSync(join(dir, 'sub', 'a.txt'))).toBe(true)
    const bad = await s.request('run', { kind: 'typed', script: `Get-Item -LiteralPath '${join(dir, 'nope')}'` })
    expect(bad?.success).toBe(false)
  }, 20000)

  // The menu itself needs a desktop and a click, so only the failure path is tested here.
  it('rejects a Windows menu for a path that does not exist', async () => {
    await expect(s.request('shellMenu', { paths: [join(dir, 'missing.txt')], x: 0, y: 0, owner: '0' })).rejects.toThrow(/Not a shell item/)
  })

  it("sends PSReadLine's token colours at startup and when the key mappings reload", async () => {
    expect(startupColors?.command?.startsWith('\x1b[')).toBe(true)
    expect(startupColors?.command).toMatch(/\[[\d;]+m$/)
    expect(Object.keys(startupColors!)).toEqual(expect.arrayContaining(['command', 'string', 'variable', 'parameter', 'comment']))
    const ev = waitFor(s, 'colors')
    const before = startupColors!.command!
    await s.request('run', {
      kind: 'silent',
      script: "Set-PSReadLineOption -Colors @{ Command = '#ff8000' }; . $__pcLoadKeys",
    })
    expect((await ev).colors.command).toBe('\x1b[38;2;255;128;0m')
    await s.request('run', { kind: 'silent', script: `Set-PSReadLineOption -Colors @{ Command = ${q(before)} }; . $__pcLoadKeys` })
  }, 30000)

  it('says hello from the pwsh it started', () => {
    expect(mainPid).toBe(s.pid)
  })

  it('answers malformed requests with an error instead of hanging', async () => {
    type AnyRequest = (op: string, args: unknown, timeout?: number | null) => Promise<unknown>
    const req = s.request.bind(s) as unknown as AnyRequest
    // Missing and ill-typed fields, in the background lane, the STA threads and the main lane.
    await expect(req('jobStop', {}, 5000)).rejects.toThrow(/missing field 'job'/)
    await expect(req('jobStop', { job: 'x' }, 5000)).rejects.toThrow()
    await expect(req('list', { path: 42 }, 5000)).rejects.toThrow(/'path' must be a string/)
    await expect(req('shellMenu', { paths: [dir] }, 5000)).rejects.toThrow(/missing field 'x'/)
    await expect(req('icons', {}, 5000)).rejects.toThrow(/missing field 'items'/)
    await expect(req('cd', { path: ['a'] }, 5000)).rejects.toThrow(/'path' must be a string/)
    await expect(req('nope', {}, 5000)).rejects.toThrow(/unknown op: nope/)
    // The session still works.
    expect((await s.request('list', { path: dir })).items.some((i) => i.n === 'a.txt')).toBe(true)
  })

  it('fails pending requests when the pipe closes', async () => {
    const s2 = new PwshSession({ bridgeDir, cwd: dir, cols: 100, rows: 20 })
    try {
      const hello = waitFor(s2, 'hello', 30000)
      await s2.start()
      await hello
      await waitFor(s2, 'prompt', 30000).catch(() => undefined)
      // A command that keeps the main lane busy, so the cd behind it waits.
      const busy = waitFor(s2, 'busy')
      const running = s2.request('run', { kind: 'typed', script: 'Start-Sleep -Seconds 2; [PwshCommander.Bridge.Engine]::Disconnect()' })
      await busy
      const cd = s2.request('cd', { path: join(dir, 'sub') })
      await expect(running).rejects.toThrow(/bridge disconnected/)
      await expect(cd).rejects.toThrow(/bridge disconnected/)
      // Requests while disconnected time out rather than wait for ever.
      await expect(s2.request('drives', {}, 500)).rejects.toThrow(/no answer/)
    } finally {
      s2.dispose()
    }
  }, 60000)

  // The typed request arrives while the silent one runs: it is taken by the same wake, and its own wake key stays in
  // the input buffer, where the command reads it instead of PSReadLine.
  it('wakes again after a command read the wake key from the console', async () => {
    const slow = s.request('run', { kind: 'silent', script: 'Start-Sleep -Milliseconds 800' })
    await new Promise((r) => setTimeout(r, 300))
    const reads = s.request('run', { kind: 'typed', script: 'Start-Sleep -Milliseconds 200; while ([Console]::KeyAvailable) { $null = [Console]::ReadKey($true) }' })
    await slow
    await reads
    expect((await s.request('run', { kind: 'typed', script: '$null = 1' }, 5000))?.success).toBe(true)
  })

  // ApiVersion 1: every public command is in the docs' API reference, and every command named there exists.
  it('documents every public command', async () => {
    const file = join(dir, 'public-commands.txt')
    await s.request('run', {
      kind: 'silent',
      script:
        `$__b = ${q(bridgeDir)}; @(Get-Command -Name '*-Pc*', Remove-ItemToRecycleBin -CommandType Function, Cmdlet | ` +
        `Where-Object { $_.Source -eq 'PwshCommander.Bridge' -or ($_.ScriptBlock.File -and $_.ScriptBlock.File.StartsWith($__b, 'OrdinalIgnoreCase')) } | ` +
        `ForEach-Object Name | Sort-Object -Unique) | Set-Content -LiteralPath ${q(file)}`,
    })
    const actual = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).sort()
    const doc = readFileSync(resolve(testsDir, '../docs/plugins.md'), 'utf8')
    const ref = doc.slice(doc.indexOf('## API reference'), doc.indexOf('### What is private'))
    const documented = [...new Set([...ref.matchAll(/(?:^|`)([A-Z][a-z]+-(?:Pc[A-Za-z]+|ItemToRecycleBin))\b/gm)].map((m) => m[1]))].sort()
    expect(actual).toContain('Set-PcKey')
    expect(actual).toEqual(documented)
  })

  it('documents every UI action id', () => {
    const doc = readFileSync(resolve(testsDir, '../docs/plugins.md'), 'utf8')
    const block = doc.slice(doc.indexOf('#### UI action ids')).split('```')[1]
    // The action table (createActions in store/actions.ts), read as text: the store needs a DOM to load.
    const src = readFileSync(resolve(testsDir, '../src/renderer/src/store/actions.ts'), 'utf8')
    const table = src.slice(src.indexOf('export function createActions'))
    const ids = [...new Set([...table.slice(0, table.search(/\r?\n}/)).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]))]
    expect(ids).toContain('cursorUp')
    expect(block.split(/\s+/).filter(Boolean).sort()).toEqual(ids.sort())
  })

  // Terminal tabs: each tab is its own PwshSession with its own pipe; neither sees the other's commands.
  it('runs a second session side by side, independently', async () => {
    const sub = join(dir, 'sub')
    const s2 = new PwshSession({ bridgeDir, cwd: sub, cols: 100, rows: 20 })
    try {
      expect(s2.pipeName).not.toBe(s.pipeName)
      const hello = waitFor(s2, 'hello', 30000)
      await s2.start()
      const h = await hello
      expect(h.location).toBe(sub)
      expect(h.pid).not.toBe(mainPid)
      await waitFor(s2, 'prompt', 30000).catch(() => undefined)

      const firstLocs: string[] = []
      const onFirst = (e: BridgeEvent): void => {
        if (e.t === 'loc') firstLocs.push(e.path)
      }
      s.on('event', onFirst)
      const loc = waitFor(s2, 'loc')
      const [r2] = await Promise.all([
        s2.request('run', { kind: 'typed', script: '$tabVar = 2; Set-Location ..' }),
        s.request('run', { kind: 'typed', script: '$tabVar = 1' }),
      ])
      expect(r2?.success).toBe(true)
      expect((await loc).path).toBe(dir)
      s.off('event', onFirst)
      expect(firstLocs).toEqual([])

      const r = await s.request('run', { kind: 'typed', script: 'if ($tabVar -ne 1) { throw "shared" }' })
      expect(r?.success).toBe(true)
    } finally {
      s2.dispose()
    }
  }, 60000)
})

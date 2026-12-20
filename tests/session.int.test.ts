// Integration test: real pwsh.exe under ConPTY + the built bridge. Run with `pnpm test:int`
// (needs `pnpm bridge` first). Exercises the risky part of the design: running UI requests
// on the main runspace while PSReadLine waits at the prompt.
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from './session'
import type { BridgeEvent, DecorateEvent, DialogEvent, DialogPreview, DriveInfo, FileHead, JobInfo, Listing, OverwriteAnswer, PcKeysDef, PluginInfo, ProgressBar, PsColors } from '../src/shared/protocol'
import { DEFAULT_IN_TERMINAL, defaultKeymap, keymapFromDef } from '../src/renderer/src/lib/keys'
import * as ps from '../src/renderer/src/lib/ps'
import { toolbarIconError } from '../src/renderer/src/lib/toolbar'
import { q } from '../src/renderer/src/lib/ps'
import { startFakeAzure, SUBSCRIPTION, TENANT, TEST_TOKEN } from './fixtures/fakeAzure'
import { startFakeS3 } from './fixtures/fakeS3'

const bridgeDir = resolve(__dirname, '../resources/bridge')
const hasGit = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

function waitFor<T extends BridgeEvent['t']>(s: PwshSession, t: T, timeout = 15000): Promise<Extract<BridgeEvent, { t: T }>> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`timeout waiting for ${t}`)), timeout)
    const on = (e: BridgeEvent): void => {
      if (e.t === t) {
        clearTimeout(timer)
        s.off('event', on)
        res(e as Extract<BridgeEvent, { t: T }>)
      }
    }
    s.on('event', on)
  })
}

describe('PwshSession + bridge', () => {
  let s: PwshSession
  let dir: string
  let out = ''
  let startupKeys: PcKeysDef | null = null
  let startupColors: PsColors | null = null
  let mainPid = 0
  let startHello: Extract<BridgeEvent, { t: 'hello' }>

  beforeAll(async () => {
    // Long names: on GitHub's runners %TEMP% is a short (8.3) path, C:\Users\RUNNER~1\…, while pwsh reports
    // locations with long names.
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-')))
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.txt'), 'hello')
    writeFileSync(join(dir, "it's.txt"), 'quote')
    // Invoke-PcAdmin starts its helper without a UAC prompt (not elevated), so the whole path is testable.
    process.env.PWSHCMD_ADMIN_NOELEVATE = '1'
    s = new PwshSession({ bridgeDir, cwd: dir, cols: 120, rows: 30, shippedPluginsPath: join(dir, 'no-shipped-plugins') })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'keys' && !startupKeys) startupKeys = e.def
      if (e.t === 'colors' && !startupColors) startupColors = e.colors
    })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    startHello = await hello.catch((e: Error) => {
      throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
    })
    mainPid = startHello.pid
    await waitFor(s, 'prompt', 30000).catch(() => undefined)
  }, 60000)

  it('sends the regional date format in its hello', () => {
    const f = startHello.dateFormat
    expect(f?.date).toBeTruthy()
    expect(f?.time).toBeTruthy()
    expect(f?.months).toHaveLength(12)
    expect(f?.days).toHaveLength(7)
  })

  afterAll(() => s?.dispose())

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

  describe('overwrite questions', () => {
    const typed = (script: string) => s.request('run', { kind: 'typed', script })
    let root: string
    const p = (...parts: string[]): string => join(root, ...parts)
    const text = (...parts: string[]): string => readFileSync(p(...parts), 'utf8')
    /** Writes files (relative path → content) below root. */
    const files = (tree: Record<string, string>): void => {
      for (const [rel, content] of Object.entries(tree)) {
        mkdirSync(dirname(p(rel)), { recursive: true })
        writeFileSync(p(rel), content)
      }
    }

    beforeAll(() => {
      root = join(dir, 'ow')
      mkdirSync(root)
    })

    /** Answers each question with answer(file name); returns the targets asked about, in order. */
    async function answering<T>(answer: (name: string) => OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: string[] }> {
      const asked: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer: answer(e.target.split('\\').pop() ?? '') })
      }
      s.on('event', on)
      try {
        return { result: await run(), asked }
      } finally {
        s.off('event', on)
      }
    }

    it('copies a folder into an existing one, asking about each existing file', async () => {
      files({ 'c/src/f1.txt': 'new1', 'c/src/f2.txt': 'new2', 'c/src/deep/f3.txt': 'new3', 'c/src/f4.txt': 'new4' })
      files({ 'c/dst/src/f1.txt': 'old1', 'c/dst/src/f2.txt': 'old2', 'c/dst/src/deep/f3.txt': 'old3' })
      const answers: Record<string, OverwriteAnswer> = { 'f1.txt': 'overwrite', 'f2.txt': 'skip', 'f3.txt': 'overwrite' }
      const { result, asked } = await answering((n) => answers[n], () => typed(ps.copyCmd(q(p('c', 'src')), p('c', 'dst'))))
      expect(result?.success).toBe(true)
      expect(asked.sort()).toEqual([p('c', 'dst', 'src', 'deep', 'f3.txt'), p('c', 'dst', 'src', 'f1.txt'), p('c', 'dst', 'src', 'f2.txt')])
      expect(text('c', 'dst', 'src', 'f1.txt')).toBe('new1')
      expect(text('c', 'dst', 'src', 'f2.txt')).toBe('old2') // skipped
      expect(text('c', 'dst', 'src', 'deep', 'f3.txt')).toBe('new3')
      expect(text('c', 'dst', 'src', 'f4.txt')).toBe('new4') // no question for a new file
    }, 20000)

    it('keeps "Overwrite all" and "Skip all" for the rest of the command', async () => {
      files({ 'all/src/a.txt': 'new', 'all/src/b.txt': 'new', 'all/src/c.txt': 'new' })
      files({ 'all/dst/a.txt': 'old', 'all/dst/b.txt': 'old', 'all/dst/c.txt': 'old' })
      const srcs = ['a.txt', 'b.txt', 'c.txt'].map((n) => q(p('all', 'src', n))).join(',')
      const skipped = await answering(() => 'skipAll', () => typed(ps.copyCmd(srcs, p('all', 'dst'))))
      expect(skipped.asked).toHaveLength(1)
      expect(['a.txt', 'b.txt', 'c.txt'].map((n) => text('all', 'dst', n))).toEqual(['old', 'old', 'old'])
      const all = await answering(() => 'overwriteAll', () => typed(ps.copyCmd(srcs, p('all', 'dst'))))
      expect(all.result?.success).toBe(true)
      expect(all.asked).toHaveLength(1)
      expect(['a.txt', 'b.txt', 'c.txt'].map((n) => text('all', 'dst', n))).toEqual(['new', 'new', 'new'])
    }, 20000)

    it('overwrites without asking with -Force, and fails on Cancel', async () => {
      files({ 'f/a.txt': 'new', 'f/b.txt': 'new', 'f/dst/a.txt': 'old', 'f/dst/b.txt': 'old' })
      const srcs = [q(p('f', 'a.txt')), q(p('f', 'b.txt'))].join(',')
      const cancelled = await answering(() => 'cancel', () => typed(ps.copyCmd(srcs, p('f', 'dst'))))
      expect(cancelled.result?.success).toBe(false)
      expect(cancelled.asked).toHaveLength(1) // nothing more after Cancel
      expect([text('f', 'dst', 'a.txt'), text('f', 'dst', 'b.txt')]).toEqual(['old', 'old'])
      const forced = await answering(() => 'cancel', () => typed(ps.copyCmd(srcs, p('f', 'dst'), true)))
      expect(forced.result?.success).toBe(true)
      expect(forced.asked).toEqual([])
      expect([text('f', 'dst', 'a.txt'), text('f', 'dst', 'b.txt')]).toEqual(['new', 'new'])
    }, 20000)

    it('copies and moves one item under a new name', async () => {
      files({ 'r/a.txt': 'a', 'r/old.txt': 'old' })
      const none = await answering(() => 'cancel', () => typed(ps.copyCmd(q(p('r', 'a.txt')), p('r', 'copy.txt'))))
      expect(none.asked).toEqual([])
      expect(text('r', 'copy.txt')).toBe('a')
      const moved = await answering(() => 'overwrite', () => typed(ps.moveCmd(q(p('r', 'copy.txt')), p('r', 'old.txt'))))
      expect(moved.result?.success).toBe(true)
      expect(moved.asked).toEqual([p('r', 'old.txt')])
      expect(text('r', 'old.txt')).toBe('a')
      expect(existsSync(p('r', 'copy.txt'))).toBe(false)
      // Into the folder it is in: the same file.
      expect((await typed(ps.copyCmd(q(p('r', 'a.txt')), p('r'))))?.success).toBe(false)
    }, 20000)

    it('moves a folder into an existing one, leaving skipped files in the source', async () => {
      files({ 'm/src/a.txt': 'new', 'm/src/b.txt': 'new', 'm/src/sub/c.txt': 'new', 'm/dst/src/a.txt': 'old' })
      const { result, asked } = await answering(() => 'skip', () => typed(ps.moveCmd(q(p('m', 'src')), p('m', 'dst'))))
      expect(result?.success).toBe(true)
      expect(asked).toEqual([p('m', 'dst', 'src', 'a.txt')])
      expect(text('m', 'dst', 'src', 'a.txt')).toBe('old')
      expect(text('m', 'dst', 'src', 'b.txt')).toBe('new')
      expect(text('m', 'dst', 'src', 'sub', 'c.txt')).toBe('new')
      // Only the skipped file stays behind.
      expect(existsSync(p('m', 'src', 'a.txt'))).toBe(true)
      expect(existsSync(p('m', 'src', 'b.txt'))).toBe(false)
      expect(existsSync(p('m', 'src', 'sub'))).toBe(false)
    }, 20000)

    it('withdraws the question when the command is stopped with Ctrl+C', async () => {
      files({ 'stop/a.txt': 'new', 'stop/dst/a.txt': 'old' })
      const asked = waitFor(s, 'overwrite')
      const run = typed(ps.copyCmd(q(p('stop', 'a.txt')), p('stop', 'dst')))
      const e = await asked
      const done = waitFor(s, 'overwriteDone')
      s.write('\x03')
      expect((await done).ask).toBe(e.ask)
      expect((await run)?.success).toBe(false)
      expect(text('stop', 'dst', 'a.txt')).toBe('old')
      await expect(s.request('overwrite', { ask: e.ask, answer: 'overwrite' })).rejects.toThrow(/No such question/)
    }, 20000)

    it('asks about existing files when unpacking and copying into an archive', async () => {
      files({ 'z/in/a.txt': 'zipped' })
      const zip = p('z', 'z.zip')
      expect((await typed(ps.packCmd(q(p('z', 'in')), zip)))?.success).toBe(true)
      expect((await typed(ps.unpackCmd(q(zip), p('z', 'out'))))?.success).toBe(true)
      writeFileSync(p('z', 'out', 'in', 'a.txt'), 'changed')
      const unpack = await answering(() => 'skip', () => typed(ps.unpackCmd(q(zip), p('z', 'out'))))
      expect(unpack.asked).toEqual([p('z', 'out', 'in', 'a.txt')])
      expect(text('z', 'out', 'in', 'a.txt')).toBe('changed')
      // Into the archive: its entry of the same name.
      const into = await answering(() => 'overwrite', () => typed(ps.archiveCopyCmd(q(p('z', 'out', 'in', 'a.txt')), join(zip, 'in'), false)))
      expect(into.result?.success).toBe(true)
      expect(into.asked).toEqual([join(zip, 'in', 'a.txt')])
      expect((await s.request('read', { path: join(zip, 'in', 'a.txt') })).text).toBe('changed')
      // -Force asks nothing.
      const forced = await answering(() => 'cancel', () => typed(ps.unpackCmd(q(zip), p('z', 'out'), true)))
      expect(forced.asked).toEqual([])
    }, 30000)
  })

  describe('zip archives', () => {
    const typed = (script: string) => s.request('run', { kind: 'typed', script })
    let src: string
    let zip: string

    beforeAll(() => {
      src = join(dir, 'zsrc')
      mkdirSync(join(src, 'deep'), { recursive: true })
      writeFileSync(join(src, 'one.txt'), 'first')
      writeFileSync(join(src, 'deep', 'two.txt'), 'second')
      zip = join(dir, 'zout', 'pack.zip')
    })

    it('packs with the generated command and lists the archive like a folder', async () => {
      expect((await typed(ps.packCmd(q(src), zip)))?.success).toBe(true)
      const root = await s.request('list', { path: zip })
      expect(root).toMatchObject({ provider: 'Archive', path: zip, parent: join(dir, 'zout'), archive: zip })
      // Inside a zip, the space of the drive the archive is on.
      expect(root.space?.total).toBe((await s.request('list', { path: dir })).space?.total)
      expect(root.items.map((i) => `${i.n}${i.d ? '/' : ''}`)).toEqual(['zsrc/'])
      const inner = await s.request('list', { path: join(zip, 'zsrc') })
      expect(inner.parent).toBe(zip)
      expect(inner.items.map((i) => `${i.n}${i.d ? '/' : ''}`).sort()).toEqual(['deep/', 'one.txt'])
      expect(inner.items.find((i) => i.n === 'one.txt')?.s).toBe(5)
      await expect(s.request('list', { path: join(zip, 'nope') })).rejects.toThrow(/Not found/)
    }, 20000)

    it('lists folders and archives on a share without a drive letter, without the provider prefix', async (ctx) => {
      // The temporary folder through the administrative share: \\localhost\C$\…
      const unc = (p: string): string => `\\\\localhost\\${p[0]}$${p.slice(2)}`
      if (!existsSync(unc(dir))) return ctx.skip()
      const share = await s.request('list', { path: `Microsoft.PowerShell.Core\\FileSystem::${unc(join(dir, 'zout'))}` })
      expect(share).toMatchObject({ provider: 'FileSystem', path: unc(join(dir, 'zout')), parent: unc(dir) })
      expect(share.items.map((i) => i.n)).toContain('pack.zip')
      const root = await s.request('list', { path: `Microsoft.PowerShell.Core\\FileSystem::${unc(zip)}` })
      expect(root).toMatchObject({ provider: 'Archive', path: unc(zip), archive: unc(zip) })
      expect(root.items.map((i) => i.n)).toEqual(['zsrc'])
      // A cd typed onto the share reports the plain path to the panels.
      const loc = waitFor(s, 'loc')
      await typed(`Set-Location -LiteralPath ${q(unc(dir))}`)
      expect((await loc).path).toBe(unc(dir))
      await typed(`Set-Location -LiteralPath ${q(dir)}`)
    }, 20000)

    it('reads and sizes entries inside an archive', async () => {
      const head = await s.request('read', { path: join(zip, 'zsrc', 'deep', 'two.txt') })
      expect(head.text).toBe('second')
      expect(await s.request('dirSize', { path: join(zip, 'zsrc') })).toMatchObject({ size: 11, files: 2 })
    })

    it('copies in, moves, renames, makes folders and deletes inside an archive', async () => {
      const z = (...p: string[]): string => join(zip, 'zsrc', ...p)
      expect((await typed(ps.archiveMkdirCmd(z('new'))))?.success).toBe(true)
      expect((await typed(ps.archiveCopyCmd(q(join(dir, 'a.txt')), z('new'), false)))?.success).toBe(true)
      expect((await typed(ps.archiveCopyCmd(q(z('one.txt')), z('deep'), true)))?.success).toBe(true)
      expect((await typed(ps.archiveRenameCmd(z('deep'), 'renamed')))?.success).toBe(true)
      const names = async (p: string): Promise<string[]> => (await s.request('list', { path: p })).items.map((i) => i.n).sort()
      expect(await names(z())).toEqual(['new', 'renamed'])
      expect(await names(z('new'))).toEqual(['a.txt'])
      expect(await names(z('renamed'))).toEqual(['one.txt', 'two.txt'])
      expect((await typed(ps.archiveRemoveCmd(q(z('new', 'a.txt')))))?.success).toBe(true)
      expect(await names(z('new'))).toEqual([]) // the emptied folder stays
      // A failing item is an error ($? false), like Copy-Item.
      expect((await typed(ps.archiveCopyCmd(q(z('renamed')), z('renamed', 'one.txt'), false)))?.success).toBe(false)
    }, 30000)

    it('copies out of an archive and unpacks whole archives', async () => {
      const out1 = join(dir, 'zcopy')
      expect((await typed(ps.archiveCopyCmd(q(join(zip, 'zsrc', 'renamed')), out1, false)))?.success).toBe(true)
      expect(readFileSync(join(out1, 'renamed', 'two.txt'), 'utf8')).toBe('second')
      const out2 = join(dir, 'zunpack')
      expect((await typed(ps.unpackCmd(q(zip), out2)))?.success).toBe(true)
      expect(readFileSync(join(out2, 'zsrc', 'renamed', 'one.txt'), 'utf8')).toBe('first')
      expect(existsSync(join(out2, 'zsrc', 'new'))).toBe(true)
    }, 20000)

    it('refuses entries that would land outside the destination and keeps the Mark of the Web', async () => {
      const evil = join(dir, 'zevil', 'evil.zip')
      mkdirSync(dirname(evil), { recursive: true })
      const entries = ['../escape.txt', 'ok/../../escape2.txt', 'C:/escape3.txt', 'good.txt'].map(q).join(',')
      const make =
        `$f = [IO.File]::Create(${q(evil)}); $z = [IO.Compression.ZipArchive]::new($f, 'Create'); ` +
        `foreach ($n in ${entries}) { $w = [IO.StreamWriter]::new($z.CreateEntry($n).Open()); $w.Write('x'); $w.Dispose() }; ` +
        `$z.Dispose(); Set-Content -LiteralPath ${q(evil)} -Stream Zone.Identifier -Value "[ZoneTransfer]\`r\`nZoneId=3"`
      expect((await typed(make))?.success).toBe(true)

      const out = join(dir, 'zevil', 'out')
      // The hostile sources fail ($? false); the good one is still unpacked.
      expect((await typed(ps.unpackCmd(q(evil), out)))?.success).toBe(false)
      expect(readFileSync(join(out, 'good.txt'), 'utf8')).toBe('x')
      expect(readFileSync(join(out, 'good.txt:Zone.Identifier'), 'utf8')).toContain('ZoneId=3')
      for (const p of [join(dir, 'zevil', 'escape.txt'), join(dir, 'escape2.txt'), join(dir, 'zevil', 'escape2.txt'), 'C:\\escape3.txt'])
        expect(existsSync(p)).toBe(false)

      // Copying the folder out of the archive and viewing the entry are refused too.
      expect((await typed(ps.archiveCopyCmd(q(`${evil}\\ok`), out, false)))?.success).toBe(false)
      expect(existsSync(join(dir, 'zevil', 'escape2.txt'))).toBe(false)
      await expect(s.request('media', { path: `${evil}\\ok\\..\\..\\escape2.txt`, decode: false })).rejects.toThrow(/Unsafe path/)
    }, 30000)
  })

  it('finds files by name and text, inside zip archives too, and keeps them in $found', async () => {
    const root = join(dir, 'findme')
    mkdirSync(join(root, 'deep'), { recursive: true })
    writeFileSync(join(root, 'a.md'), 'Needle here')
    writeFileSync(join(root, 'deep', 'b.md'), 'no match')
    writeFileSync(join(root, 'deep', 'c.txt'), 'needle')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(join(root, 'deep')), join(root, 'z.zip')) }))?.success).toBe(true)
    const opts: ps.FindOptions = {
      name: '*.md;*.txt',
      nameRegex: false,
      paths: q(root),
      depth: -1,
      archives: true,
      text: 'needle',
      caseSensitive: false,
      wholeWord: true,
      textRegex: false,
      notContaining: false,
    }
    const report = join(dir, 'found.txt')
    expect((await s.request('run', { kind: 'typed', script: ps.findCmd(opts) }))?.success).toBe(true)
    await s.request('run', { kind: 'typed', script: `$found.FullName | Sort-Object | Set-Content -LiteralPath ${q(report)}` })
    expect(readFileSync(report, 'utf8').trim().split(/\r?\n/)).toEqual(
      [join(root, 'a.md'), join(root, 'deep', 'c.txt'), join(root, 'z.zip', 'deep', 'c.txt')].sort(),
    )
    // Listed in the terminal like Get-ChildItem (a long path wraps).
    expect(out.replace(/\r?\n/g, '')).toContain('Directory: ' + root)
    // Depth 0 and case-sensitive text: only the top folder, and "Needle" does not match "needle".
    await s.request('run', { kind: 'typed', script: ps.findCmd({ ...opts, depth: 0, caseSensitive: true }) + ' | Out-Null' })
    await s.request('run', { kind: 'typed', script: `@($found).Count | Set-Content -LiteralPath ${q(report)}` })
    expect(readFileSync(report, 'utf8').trim()).toBe('0')

    // Alt+F7 then shows $found in the list popup (Show-PcList): files and zip entries in one table view.
    const shown = waitFor(s, 'list')
    out = ''
    expect((await s.request('run', { kind: 'typed', script: ps.findAndShowCmd(opts) }))?.success).toBe(true)
    expect(out).not.toContain('Directory: ' + root) // only the popup lists them
    const l = await shown
    expect(l.title).toBe('Find: *.md;*.txt containing "needle"')
    expect(l.provider).toBe('Archive') // files and zip entries: the archive cmdlets take both
    expect(l.items.map((i) => i.p).sort()).toEqual(
      [join(root, 'a.md'), join(root, 'deep', 'c.txt'), join(root, 'z.zip', 'deep', 'c.txt')].sort(),
    )
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Mode', 'LastWriteTime', 'Length', 'Name'])
    const entry = l.items.find((i) => i.p.includes('z.zip'))
    expect(entry?.f?.[3]).toBe('c.txt') // the zip entry's own Name fills the files' Name column
    expect(entry?.s).toBe(6)
  }, 30000)

  it('shows any collection with Show-PcList, columns by its type', async () => {
    const shown = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: "Get-ChildItem Env: | Where-Object Name -eq 'Path' | Show-PcList -Title Env" })
    const l = await shown
    expect(l.title).toBe('Env')
    expect(l.provider).toBe('Environment')
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Value'])
    expect(l.items).toHaveLength(1)
    expect(l.items[0].p).toMatch(/Environment::Path$/i)

    // Objects without a path or format data: their properties; an empty list still opens.
    const custom = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: 'Show-PcList @([pscustomobject]@{ Name = "x"; Size = 3 })' })
    const c = await custom
    expect(c.format?.columns.map((x) => x.label)).toEqual(['Name', 'Size'])
    expect(c.items[0].p).toBe('')
    const empty = waitFor(s, 'list')
    await s.request('run', { kind: 'typed', script: 'Show-PcList @() -Title Nothing' })
    expect((await empty).items).toEqual([])
  })

  it('selects items in a panel with Select-PcItem', async () => {
    const sub = join(dir, 'sub')
    s.setSelection(
      { dir, provider: 'FileSystem', selected: [], cursor: null },
      { dir: sub, provider: 'FileSystem', selected: [], cursor: null },
    )
    // Items of the active panel's folder: their names, in the active panel.
    let sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: `Get-ChildItem -LiteralPath '${dir}' -Filter *.txt | Select-PcItem` })
    let e = await sel
    expect(e).toMatchObject({ side: 'active', dir: null, add: false })
    expect([...e.names].sort()).toEqual(expect.arrayContaining(['a.txt', "it's.txt"]))

    // A path elsewhere: the panel goes to its folder; -Other -Add pass through; bare names are kept as they are.
    writeFileSync(join(sub, 'b.txt'), 'b')
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: `Select-PcItem '${join(sub, 'b.txt')}' -Add` })
    e = await sel
    expect(e).toMatchObject({ side: 'active', dir: sub, names: ['b.txt'], add: true })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "'x.txt' | Select-PcItem -Other" })
    expect(await sel).toMatchObject({ side: 'other', dir: null, names: ['x.txt'] })

    // Registry keys match the panel's folder through its drive; no input clears the selection.
    s.setSelection({ dir: 'HKCU:\\Software', provider: 'Registry', selected: [], cursor: null }, { dir, provider: 'FileSystem', selected: [], cursor: null })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "Get-Item 'HKCU:\\Software\\Microsoft' | Select-PcItem" })
    expect(await sel).toMatchObject({ dir: null, names: ['Microsoft'] })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: "Get-Item 'HKCU:\\Environment' | Select-PcItem" })
    expect(await sel).toMatchObject({ dir: 'HKCU:\\', names: ['Environment'] })
    sel = waitFor(s, 'select')
    await s.request('run', { kind: 'typed', script: 'Select-PcItem @()' })
    expect(await sel).toMatchObject({ names: [], dir: null, add: false })
  }, 30000)

  it('hands the media viewer plain files: zip entries extracted, TIFF decoded to PNG', async () => {
    const media = join(dir, 'media')
    mkdirSync(media)
    const tif = join(media, 'pic.tif')
    const script = `Add-Type -AssemblyName System.Drawing; $b = [Drawing.Bitmap]::new(3, 2); $b.Save(${q(tif)}, [Drawing.Imaging.ImageFormat]::Tiff); $b.Dispose()`
    expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
    expect((await s.request('media', { path: tif })).path).toBe(tif)

    const png = (await s.request('media', { path: tif, decode: true })).path
    expect(png).toMatch(/\.png$/)
    expect(readFileSync(png).subarray(1, 4).toString()).toBe('PNG')

    const zip = join(media, 'pics.zip')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(tif), zip) }))?.success).toBe(true)
    const fromZip = await s.request('media', { path: join(zip, 'pic.tif'), decode: true })
    expect(readFileSync(fromZip.path).subarray(1, 4).toString()).toBe('PNG')
    await expect(s.request('media', { path: join(media, 'nope.png') })).rejects.toThrow(/Not a file/)

    // A format Windows cannot decode names the Store extension to install (#168). With the JPEG XL Image
    // Extension installed, this file (no JPEG XL) fails as a broken image instead.
    const jxl = join(media, 'photo.jxl')
    writeFileSync(jxl, Buffer.from('\xff\x0a not really jpeg xl', 'latin1'))
    const err = await s.request('media', { path: jxl, decode: true }).then(
      () => null,
      (e: Error) => e.message,
    )
    expect(err).not.toBeNull()
    if (err?.includes('no decoder')) expect(err).toMatch(/\.jxl images: install the JPEG XL Image Extension from the Microsoft Store/)
  }, 30000)

  // Camera raws (#166): the bridge hands over the largest embedded JPEG. Synthetic containers wrap tiny JPEGs
  // (System.Drawing's carry no EXIF orientation); real camera files are checked with scripts/raw-preview.ps1.
  it('reads a photo’s EXIF with the Fujifilm film simulation (imageInfo)', async () => {
    const photos = join(dir, 'exif')
    mkdirSync(photos)
    // Little-endian TIFF: IFD entries [tag, type, count, value or offset]; SHORT values in the entry's first bytes.
    type Entry = [number, number, number, number]
    const ifd = (entries: Entry[]): Buffer => {
      const b = Buffer.alloc(2 + entries.length * 12 + 4)
      b.writeUInt16LE(entries.length, 0)
      entries.forEach(([tag, type, count, value], i) => {
        const e = 2 + i * 12
        b.writeUInt16LE(tag, e)
        b.writeUInt16LE(type, e + 2)
        b.writeUInt32LE(count, e + 4)
        if (type === 3) b.writeUInt16LE(value, e + 8)
        else b.writeUInt32LE(value, e + 8)
      })
      return b
    }
    const rationals = (...v: number[]): Buffer => {
      const b = Buffer.alloc(v.length * 4)
      v.forEach((x, i) => b.writeUInt32LE(x, i * 4))
      return b
    }
    // Layout: header 8, IFD0 (4 entries) 8–62, Make 62, Model 71, Exif IFD 78–132, its rationals 132–148,
    // MakerNote 148–190, GPS IFD 190–244, its rationals 244–292.
    const make = Buffer.from('FUJIFILM\0')
    const model = Buffer.from('X-Pro3\0')
    const note = Buffer.concat([Buffer.from('FUJIFILM'), rationals(12), ifd([[0x1003, 3, 1, 0x500], [0x1401, 3, 1, 0x600]])])
    const file = Buffer.concat([
      Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]),
      ifd([[271, 2, 9, 62], [272, 2, 7, 71], [34665, 4, 1, 78], [34853, 4, 1, 190]]),
      make,
      model,
      ifd([[33434, 5, 1, 132], [33437, 5, 1, 140], [34855, 3, 1, 320], [37500, 7, note.length, 148]]),
      rationals(1, 250, 28, 10),
      note,
      ifd([[1, 2, 2, 0x4e], [2, 5, 3, 244], [3, 2, 2, 0x57], [4, 5, 3, 268]]),
      rationals(47, 1, 30, 1, 0, 1, 8, 1, 15, 1, 0, 1),
    ])
    expect(file.length).toBe(292)
    const path = join(photos, 'fuji.dng')
    writeFileSync(path, file)
    const info = await s.request('imageInfo', { path })
    expect(info).toMatchObject({ make: 'FUJIFILM', model: 'X-Pro3', exposure: [1, 250], fNumber: 2.8, iso: 320, filmMode: 0x600, saturation: 0x500 })
    expect(info.lat).toBeCloseTo(47.5)
    expect(info.lon).toBeCloseTo(-8.25)

    // A cut file keeps what was read; neither it nor a file that is no photo fails.
    writeFileSync(join(photos, 'cut.dng'), file.subarray(0, 140))
    expect(await s.request('imageInfo', { path: join(photos, 'cut.dng') })).toMatchObject({ make: 'FUJIFILM', exposure: [1, 250] })
    writeFileSync(join(photos, 'junk.jpg'), Buffer.from('not a photo at all'))
    // A file that is no photo has only the file's own facts.
    const junk = await s.request('imageInfo', { path: join(photos, 'junk.jpg') })
    expect(Object.keys(junk).sort()).toEqual(['fileSize', 'modified'])
    expect(junk.fileSize).toBe(18)
  })

  // The explain viewer's facts (#174, Describe.cs).
  it('describes files, folders, zip archives and their entries, programs and items (describe)', async () => {
    const root = join(dir, 'explain')
    mkdirSync(join(root, 'sub'), { recursive: true })
    const row = (d: { facts: { rows: { label: string; value: string; bytes?: number }[] } }, label: string) => d.facts.rows.find((r) => r.label === label)

    // Text: encoding, line endings, lines, hash, the excerpt.
    const text = join(root, 'notes.txt')
    writeFileSync(text, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\ntwo\r\nthree')]))
    const t = await s.request('describe', { path: text, maxBytes: 65536 })
    expect(t).toMatchObject({ path: text, kind: 'file', describer: 'generic', provider: 'FileSystem' })
    // The built-in describer's version with its shipped instructions' (resources/agent/describers).
    expect(t.version).toMatch(/^2\/[0-9a-f]{12}$/)
    expect(t.instructions).toMatch(/^Explain what this file is/)
    expect(t.stamp).toMatch(/^18\|\d+$/)
    expect(row(t, 'Size')?.bytes).toBe(18)
    expect(row(t, 'Encoding')?.value).toBe('UTF-8 with BOM')
    expect(row(t, 'Line endings')?.value).toBe('CRLF')
    expect(row(t, 'Lines')?.value).toBe('3')
    expect(row(t, 'SHA-256')?.value).toMatch(/^[0-9A-F]{64}$/)
    expect(t.text).toBe('one\r\ntwo\r\nthree')
    expect(t.facts.rows[0].label).toBe('Type')

    // A binary with an unknown extension: its type from its bytes, a hex dump for the model.
    const bin = join(root, 'blob.pcx-unknown')
    writeFileSync(bin, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]))
    const b = await s.request('describe', { path: bin, maxBytes: 65536 })
    expect(row(b, 'Type')?.value).toBe('PNG image')
    expect(b.text).toMatch(/^0000 {2}89 50 4E 47/)
    expect(row(b, 'Encoding')).toBeUndefined()

    // A folder: counts, size, by extension.
    writeFileSync(join(root, 'sub', 'a.md'), '# A')
    const f = await s.request('describe', { path: root, maxBytes: 65536 })
    expect(f).toMatchObject({ kind: 'folder', describer: 'folder', stamp: '' })
    expect(row(f, 'Files')?.value).toBe('3')
    expect(row(f, 'Folders')?.value).toBe('1')
    expect(f.facts.markdown).toContain('By extension')
    expect(f.text).toContain('sub\\a.md')

    // A zip archive, an entry in it and a folder in it.
    const zip = join(dir, 'explain.zip')
    expect((await s.request('run', { kind: 'typed', script: ps.packCmd(q(root), zip) }))?.success).toBe(true)
    const z = await s.request('describe', { path: zip, maxBytes: 65536 })
    expect(z.describer).toBe('archive')
    expect(row(z, 'Files')?.value).toBe('3')
    expect(z.text).toContain('explain/sub/a.md')
    const e = await s.request('describe', { path: join(zip, 'explain', 'notes.txt'), maxBytes: 65536 })
    expect(e).toMatchObject({ kind: 'file', describer: 'generic', text: 'one\r\ntwo\r\nthree' })
    expect(row(e, 'CRC-32')?.value).toMatch(/^[0-9A-F]{8}$/)
    expect(e.facts.summary).toContain('in a zip archive')
    const zf = await s.request('describe', { path: join(zip, 'explain', 'sub'), maxBytes: 65536 })
    expect(zf).toMatchObject({ kind: 'folder', describer: 'folder' })
    expect(row(zf, 'Files')?.value).toBe('1')

    // A program: version info, the PE header, the signature.
    const notepad = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'notepad.exe')
    if (existsSync(notepad)) {
      const p = await s.request('describe', { path: notepad, maxBytes: 4096 })
      expect(p.describer).toBe('executable')
      expect(row(p, 'Machine')?.value).toMatch(/x64|ARM64/)
      expect(row(p, 'Kind')?.value).toContain('Windows GUI')
    }

    // An item of another provider: its properties.
    const env = await s.request('describe', { path: 'Env:\\PWSHCMD_PIPE', maxBytes: 4096 })
    expect(env).toMatchObject({ kind: 'item', describer: 'item' })
    expect(row(env, 'Provider')?.value).toBe('Environment')
    expect(env.text).toContain('PWSHCMD_PIPE')

    await expect(s.request('describe', { path: join(root, 'nope.txt'), maxBytes: 4096 })).rejects.toThrow()
  }, 60000)

  it('describes Office documents in parts, data, logs and code with its project (content describers)', async () => {
    const root = join(dir, 'content')
    mkdirSync(join(root, 'proj', 'src', 'logs'), { recursive: true })
    const row = (d: { facts: { rows: { label: string; value: string }[] } }, label: string) => d.facts.rows.find((r) => r.label === label)?.value

    // A workbook with two sheets, written as the zip it is; with a small maxBytes its sheets become parts.
    const xlsx = join(root, 'budget.xlsx')
    const sheet = (rows: string[][]): string =>
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
        .map((r, i) => `<row r="${i + 1}">${r.map((v, j) => `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join('')}</row>`)
        .join('')}</sheetData></worksheet>`
    // Only a sheet's first 21 rows are read: long cells make each sheet worth a part.
    const long = Array.from({ length: 30 }, (_, i) => [`Item ${i} ${'lorem '.repeat(8)}`, `${i * 10}`, 'note '.repeat(8)])
    const entries: Record<string, string> = {
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      'docProps/core.xml':
        '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Budget 2027</dc:title><dc:creator>Finance</dc:creator></cp:coreProperties>',
      'xl/workbook.xml':
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Income" sheetId="1" r:id="rId1"/><sheet name="Costs" sheetId="2" r:id="rId2"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': sheet([['Source', 'Amount', 'Note'], ...long]),
      'xl/worksheets/sheet2.xml': sheet([['Cost', 'Amount', 'Note'], ...long]),
    }
    const zipScript = [
      'Add-Type -AssemblyName System.IO.Compression',
      `$fs = [IO.File]::Create(${q(xlsx)}); $za = [IO.Compression.ZipArchive]::new($fs, 'Create')`,
      ...Object.entries(entries).map(
        ([n, t]) => `$w = [IO.StreamWriter]::new($za.CreateEntry(${q(n)}).Open()); $w.Write(${q(t)}); $w.Dispose()`,
      ),
      '$za.Dispose(); $fs.Dispose()',
    ].join('; ')
    expect((await s.request('run', { kind: 'typed', script: zipScript }))?.success).toBe(true)
    const x = await s.request('describe', { path: xlsx, maxBytes: 4096 })
    expect(x).toMatchObject({ describer: 'office' })
    expect(row(x, 'Title')).toBe('Budget 2027')
    expect(row(x, 'Author')).toBe('Finance')
    expect(row(x, 'Sheets')).toContain('Income')
    expect(x.parts?.map((p) => p.title)).toEqual(['Income', 'Costs'])
    expect(x.parts?.[0].text).toContain('Item 3')
    expect(x.instructions).toMatch(/^Explain this Office document/)
    expect(x.combine).toMatch(/^Explain the whole document/)
    expect(x.perPart).toContain('At most 400 words')
    const whole = await s.request('describe', { path: xlsx, maxBytes: 1_048_576 })
    expect(whole.parts).toBeUndefined()
    expect(whole.text).toContain('Costs')

    // CSV: delimiter, columns, rows, a column table.
    const csv = join(root, 'people.csv')
    writeFileSync(csv, 'name;age;city\r\nAda;36;London\r\nAlan;41;Wilmslow\r\n')
    const c = await s.request('describe', { path: csv, maxBytes: 65536 })
    expect(c.describer).toBe('data')
    expect(row(c, 'Delimiter')).toBe('semicolon')
    expect(row(c, 'Columns')).toBe('3')
    expect(row(c, 'Rows')).toBe('2')
    expect(c.facts.markdown).toContain('age')

    // JSON.
    const json = join(root, 'settings.json')
    writeFileSync(json, JSON.stringify({ name: 'x', port: 80, tags: [1] }))
    const j = await s.request('describe', { path: json, maxBytes: 65536 })
    expect(j.describer).toBe('data')
    expect(row(j, 'Top level')).toBe('object')
    expect(row(j, 'Keys')).toContain('port')

    // A log: counts, timestamps, distinct errors (numbers normalized).
    const log = join(root, 'app.log')
    writeFileSync(
      log,
      [
        '2026-12-18 10:00:00 INFO start',
        '2026-12-18 10:00:01 ERROR connection 17 refused',
        '2026-12-18 10:00:02 WARN slow',
        '2026-12-18 10:00:03 ERROR connection 42 refused',
      ].join('\n'),
    )
    const l = await s.request('describe', { path: log, maxBytes: 65536 })
    expect(l.describer).toBe('log')
    expect(row(l, 'Errors')).toBe('2')
    expect(row(l, 'Warnings')).toBe('1')
    expect(row(l, 'First timestamp')).toBe('2026-12-18 10:00:00')
    expect(l.facts.rows.filter((r) => r.label === 'Lines')).toHaveLength(1)
    expect(l.text).toContain('Distinct error lines')

    // Code: its project folder (package.json) and the local imports that exist.
    writeFileSync(join(root, 'proj', 'package.json'), '{}')
    writeFileSync(join(root, 'proj', 'src', 'util.ts'), 'export const x = 1\n')
    const main = join(root, 'proj', 'src', 'main.ts')
    writeFileSync(main, "import { x } from './util'\nimport fs from 'node:fs'\nimport { y } from './missing'\nexport function run() { return x }\n")
    const k = await s.request('describe', { path: main, maxBytes: 65536 })
    expect(k).toMatchObject({ describer: 'code', project: join(root, 'proj'), tools: ['read'] })
    expect(k.imports).toEqual([join(root, 'proj', 'src', 'util.ts')])
    expect(row(k, 'Local imports')).toBe('1')
    expect(k.instructions).toMatch(/^Explain this source file/)
    // A PowerShell script is a program and code: its signature row stays, the code describer explains it.
    const ps1 = join(root, 'proj', 'src', 'tool.ps1')
    writeFileSync(join(root, 'proj', 'src', 'lib.ps1'), 'function Get-X { 1 }\n')
    writeFileSync(ps1, '. $PSScriptRoot\\lib.ps1\nGet-X\n')
    const p = await s.request('describe', { path: ps1, maxBytes: 65536 })
    expect(p.describer).toBe('code')
    expect(row(p, 'Signature')).toBeDefined()
    expect(p.imports).toEqual([join(root, 'proj', 'src', 'lib.ps1')])
  }, 60000)

  it('finds the embedded JPEG preview of camera raw files', async () => {
    const raws = join(dir, 'raws')
    mkdirSync(raws)
    const jpeg = async (w: number, h: number): Promise<Buffer> => {
      const file = join(raws, `${w}x${h}.jpg`)
      const script = `Add-Type -AssemblyName System.Drawing; $b = [Drawing.Bitmap]::new(${w}, ${h}); $b.Save(${q(file)}, [Drawing.Imaging.ImageFormat]::Jpeg); $b.Dispose()`
      expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
      return readFileSync(file)
    }
    const small = await jpeg(3, 2)
    const big = await jpeg(6, 4)

    // A TIFF: IFD entries [tag, type, count, value]; SHORT (3) values sit in the entry's first two bytes.
    type Entry = [number, number, number, number]
    const ifd = (entries: Entry[], next: number, be = false): Buffer => {
      const b = Buffer.alloc(2 + entries.length * 12 + 4)
      const u16 = (v: number, at: number): number => (be ? b.writeUInt16BE(v, at) : b.writeUInt16LE(v, at))
      const u32 = (v: number, at: number): number => (be ? b.writeUInt32BE(v, at) : b.writeUInt32LE(v, at))
      u16(entries.length, 0)
      entries.forEach(([tag, type, count, value], i) => {
        const e = 2 + i * 12
        u16(tag, e)
        u16(type, e + 2)
        u32(count, e + 4)
        if (type === 3) u16(value, e + 8)
        else u32(value, e + 8)
      })
      u32(next, 2 + entries.length * 12)
      return b
    }
    const header = (be = false): Buffer => Buffer.from(be ? [0x4d, 0x4d, 0, 42, 0, 0, 0, 8] : [0x49, 0x49, 42, 0, 8, 0, 0, 0])
    const ifdSize = (n: number): number => 2 + n * 12 + 4
    const preview = async (name: string, bytes: Buffer): Promise<{ path: string; width?: number; height?: number }> => {
      const path = join(raws, name)
      writeFileSync(path, bytes)
      return s.request('media', { path, raw: 'preview' })
    }

    // IFD0's JPEGInterchangeFormat (513/514), little- and big-endian.
    const at = 8 + ifdSize(2)
    let r = await preview('le.nef', Buffer.concat([header(), ifd([[513, 4, 1, at], [514, 4, 1, small.length]], 0), small]))
    expect(r).toMatchObject({ width: 3, height: 2 })
    expect(readFileSync(r.path).equals(small)).toBe(true)
    r = await preview('be.pef', Buffer.concat([header(true), ifd([[513, 4, 1, at], [514, 4, 1, small.length]], 0, true), small]))
    expect(r).toMatchObject({ width: 3, height: 2 })

    // The largest wins: a SubIFD's (330) bigger preview over IFD0's.
    const sub = 8 + ifdSize(3)
    const subData = sub + ifdSize(2)
    r = await preview(
      'sub.dng',
      Buffer.concat([
        header(),
        ifd([[513, 4, 1, subData + big.length], [514, 4, 1, small.length], [330, 4, 1, sub]], 0),
        ifd([[513, 4, 1, subData], [514, 4, 1, big.length]], 0),
        big,
        small,
      ]),
    )
    expect(r).toMatchObject({ width: 6, height: 4 })

    // IFD0's orientation (274) turns a preview that has none of its own.
    const at3 = 8 + ifdSize(3)
    r = await preview('turned.cr2', Buffer.concat([header(), ifd([[274, 3, 1, 6], [513, 4, 1, at3], [514, 4, 1, big.length]], 0), big]))
    expect(r).toMatchObject({ width: 4, height: 6 })

    // JPEG-compressed strips of raw sensor data (CFA) are not a preview, however large; a loop of IFDs ends.
    const at6 = 8 + ifdSize(6)
    r = await preview(
      'cfa.arw',
      Buffer.concat([
        header(),
        ifd([[259, 3, 1, 7], [262, 3, 1, 32803], [273, 4, 1, at6], [279, 4, 1, big.length], [513, 4, 1, at6 + big.length], [514, 4, 1, small.length]], 8),
        big,
        small,
      ]),
    )
    expect(r).toMatchObject({ width: 3, height: 2 })
    const at5 = 8 + ifdSize(5)
    // No preview left (and Windows cannot decode these): an error, not a hang.
    await expect(
      preview('loop.orf', Buffer.concat([header(), ifd([[259, 3, 1, 7], [262, 3, 1, 32803], [273, 4, 1, at5], [279, 4, 1, big.length], [330, 4, 1, 8]], 8), big])),
    ).rejects.toThrow()

    // Offsets past the end are refused, not read.
    await expect(preview('cut.nef', Buffer.concat([header(), ifd([[513, 4, 1, 4000], [514, 4, 1, small.length]], 0), small]))).rejects.toThrow()

    // Fujifilm RAF: a big-endian offset at 84 and length at 88.
    const raf = Buffer.alloc(100)
    raf.write('FUJIFILMCCD-RAW 0201', 0, 'latin1')
    raf.writeUInt32BE(100, 84)
    raf.writeUInt32BE(big.length, 88)
    r = await preview('x.raf', Buffer.concat([raf, big]))
    expect(r).toMatchObject({ width: 6, height: 4 })

    // Canon CR3: ftyp, then a uuid box holding 8 more bytes and the PRVW box (a few fields, then the JPEG).
    const box = (type: string, body: Buffer): Buffer => {
      const b = Buffer.alloc(8)
      b.writeUInt32BE(8 + body.length, 0)
      b.write(type, 4, 'latin1')
      return Buffer.concat([b, body])
    }
    const ftyp = box('ftyp', Buffer.from('crx \0\0\0\x01crx isom', 'latin1'))
    const prvw = box('PRVW', Buffer.concat([Buffer.alloc(16), big]))
    r = await preview('x.cr3', Buffer.concat([ftyp, box('uuid', Buffer.concat([Buffer.alloc(16, 0xea), Buffer.alloc(8), prvw]))]))
    expect(r).toMatchObject({ width: 6, height: 4 })

    // Canon CRW (CIFF): the heap holds the JPEG (tag 0x2007); its table's offset is in its last 4 bytes.
    const crwHeader = Buffer.alloc(26)
    crwHeader.write('II', 0, 'latin1')
    crwHeader.writeUInt32LE(26, 2)
    crwHeader.write('HEAPCCDR', 6, 'latin1')
    const table = Buffer.alloc(2 + 10 + 4)
    table.writeUInt16LE(1, 0)
    table.writeUInt16LE(0x2007, 2)
    table.writeUInt32LE(small.length, 4)
    table.writeUInt32LE(0, 8)
    table.writeUInt32LE(small.length, 12)
    r = await preview('x.crw', Buffer.concat([crwHeader, small, table]))
    expect(r).toMatchObject({ width: 3, height: 2 })
  }, 60000)

  // Ctrl+C / Ctrl+X / Ctrl+V: Set-PcClipboard puts a file drop list on the Windows clipboard, the
  // clipboard op reads it back (with Explorer's cut flag) and empties it. Uses the real clipboard.
  it('puts files on the Windows clipboard and reads them back', async () => {
    const clip = join(dir, 'clip')
    mkdirSync(join(clip, 'sub'), { recursive: true })
    writeFileSync(join(clip, 'a.txt'), 'a')
    const paths = [join(clip, 'a.txt'), join(clip, 'sub')]
    expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(paths.map(q).join(','), false) }))?.success).toBe(true)
    expect(await s.request('clipboard', {})).toEqual({ paths, cut: false })
    expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(q(paths[0]), true) }))?.success).toBe(true)
    expect(await s.request('clipboard', {})).toEqual({ paths: [paths[0]], cut: true })
    await s.request('clipboard', { clear: true })
    expect((await s.request('clipboard', {})).paths).toEqual([])
    expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(q(join(clip, 'missing')), false) }))?.success).toBe(false)
  }, 30000)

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
      expect(def.commands.map((c) => c.name)).toEqual(['zip', 'color-items'])
      expect(def.menu.map((m) => m.title)).not.toContain('Open in new terminal')
      const extract = def.menu.find((m) => m.title === 'Extract here')
      expect(extract).toMatchObject({ target: 'file', ext: ['zip'] })
      expect(extract?.script).toContain('Expand-PcArchive')
      expect(def.menu.find((m) => m.title === 'Calculate size')).toMatchObject({ target: 'dir', action: 'toggleSelectSize' })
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
      expect(def.commands.map((c) => c.name)).toEqual(['zip', 'color-items', 'extra'])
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

      const cleared = join(dir, 'keys-clear.ps1')
      writeFileSync(cleared, ['Clear-PcKeys -Keys -Menu', 'Set-PcKey F5 copy'].join('\n'))
      const c = await loadKeys(cleared)
      expect(c.keys.map((k) => k.chord)).toEqual(['F5'])
      expect(c.menu).toEqual([])
      expect(c.commands.map((x) => x.name)).toEqual(['zip', 'color-items'])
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

  it('extracts shell icons as PNG data URLs', async () => {
    const r = await s.request('icons', {
      items: [
        { key: 'dir', path: 'folder', kind: 'dir' },
        { key: '.txt', path: join(dir, 'a.txt'), kind: 'ext' },
        { key: 'pwsh', path: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', kind: 'path' },
      ],
    })
    for (const k of ['dir', '.txt', 'pwsh']) expect(r[k]).toMatch(/^data:image\/png;base64,.{100,}/)
    expect(r.dir).not.toBe(r['.txt'])
  })

  describe('jobs', () => {
    const waitForJob = (pred: (j: JobInfo) => boolean, timeout = 20000): Promise<JobInfo> =>
      new Promise((res, rej) => {
        // The last states seen, so a timeout says where the job got stuck.
        let last: Pick<JobInfo, 'name' | 'state' | 'errors' | 'error'>[] = []
        const timer = setTimeout(() => {
          s.off('event', on)
          rej(new Error(`timeout waiting for job state; last jobs: ${JSON.stringify(last)}`))
        }, timeout)
        const on = (e: BridgeEvent): void => {
          if (e.t === 'jobs') last = e.jobs.map(({ name, state, errors, error }) => ({ name, state, errors, error }))
          const hit = e.t === 'jobs' ? e.jobs.find(pred) : undefined
          if (hit) {
            clearTimeout(timer)
            s.off('event', on)
            res(hit)
          }
        }
        s.on('event', on)
      })

    it('copies a file and a folder tree with Start-PcJob', async () => {
      const src = join(dir, 'jobsrc')
      mkdirSync(join(src, 'deep', 'er'), { recursive: true })
      writeFileSync(join(src, 'deep', 'er', 'x.txt'), 'x')
      writeFileSync(join(dir, 'big.bin'), Buffer.alloc(40 * 2 ** 20, 7)) // over 32 MB: streamed with progress
      const dest = join(dir, 'jobdest')
      const done = waitForJob((j) => j.name.startsWith('Copy 2 items') && j.state === 'Completed')
      const r = await s.request('run', { kind: 'typed', script: `Start-PcJob Copy '${src}','${join(dir, 'big.bin')}' '${dest}'` })
      expect(r?.success).toBe(true)
      const j = await done
      expect(j.errors).toBe(0)
      expect(j.name).toBe(`Copy 2 items → ${dest}`)
      expect(readFileSync(join(dest, 'jobsrc', 'deep', 'er', 'x.txt'), 'utf8')).toBe('x')
      expect(readFileSync(join(dest, 'big.bin')).length).toBe(40 * 2 ** 20)
    }, 30000)

    it('asks from a job, with the job’s name, and remembers "Overwrite all" for the job', async () => {
      const src = join(dir, 'jobow')
      mkdirSync(join(src, 'dst'), { recursive: true })
      for (const n of ['a.txt', 'b.txt']) {
        writeFileSync(join(src, n), 'new')
        writeFileSync(join(src, 'dst', n), 'old')
      }
      const asked: { job: string | null; target: string }[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push({ job: e.job, target: e.target })
        void s.request('overwrite', { ask: e.ask, answer: 'overwriteAll' })
      }
      s.on('event', on)
      try {
        const name = `Move 2 items → ${join(src, 'dst')}`
        const done = waitForJob((j) => j.name === name && !['Running', 'NotStarted'].includes(j.state))
        const paths = [q(join(src, 'a.txt')), q(join(src, 'b.txt'))].join(',')
        expect((await s.request('run', { kind: 'typed', script: ps.jobCmd('Move', paths, join(src, 'dst')) }))?.success).toBe(true)
        expect(await done).toMatchObject({ state: 'Completed', errors: 0 })
        expect(asked).toHaveLength(1)
        expect(asked[0].job).toBe(name)
        expect(readFileSync(join(src, 'dst', 'b.txt'), 'utf8')).toBe('new')
        expect(existsSync(join(src, 'a.txt'))).toBe(false)
      } finally {
        s.off('event', on)
      }
    }, 30000)

    it('stops a job that waits for an answer', async () => {
      const src = join(dir, 'jobstop')
      mkdirSync(join(src, 'dst'), { recursive: true })
      writeFileSync(join(src, 'a.txt'), 'new')
      writeFileSync(join(src, 'dst', 'a.txt'), 'old')
      const asked = waitFor(s, 'overwrite')
      const running = waitForJob((j) => j.name.startsWith('Copy a.txt → ') && j.name.includes('jobstop') && j.state === 'Running')
      await s.request('run', { kind: 'typed', script: ps.jobCmd('Copy', q(join(src, 'a.txt')), join(src, 'dst')) })
      const e = await asked
      const j = await running
      const withdrawn = waitFor(s, 'overwriteDone')
      const stopped = waitForJob((x) => x.id === j.id && x.state === 'Stopped')
      await s.request('jobStop', { job: j.id })
      expect((await withdrawn).ask).toBe(e.ask)
      expect((await stopped).state).toBe('Stopped')
      expect(readFileSync(join(src, 'dst', 'a.txt'), 'utf8')).toBe('old')
    }, 30000)

    it('packs, unpacks and extracts zip archives as jobs', async () => {
      const src = join(dir, 'jobzip')
      mkdirSync(join(src, 'in'), { recursive: true })
      writeFileSync(join(src, 'in', 'f.txt'), 'zipped')
      const zip = join(dir, 'jobzip.zip')
      // Wait for the job to end in any state, then check it: a failed job reports its error instead of a timeout.
      const ended = (name: string): Promise<JobInfo> => waitForJob((j) => j.name === name && ['Completed', 'Failed', 'Stopped'].includes(j.state))
      const ok = { state: 'Completed', errors: 0 }
      const packed = ended(`Pack jobzip → ${zip}`)
      expect((await s.request('run', { kind: 'typed', script: ps.jobCmd('Pack', q(src), zip) }))?.success).toBe(true)
      expect(await packed).toMatchObject(ok)

      const out = join(dir, 'jobunzip')
      const unpacked = ended(`Unpack jobzip.zip → ${out}`)
      await s.request('run', { kind: 'typed', script: ps.jobCmd('Unpack', q(zip), out) })
      expect(await unpacked).toMatchObject(ok)
      expect(readFileSync(join(out, 'jobzip', 'in', 'f.txt'), 'utf8')).toBe('zipped')

      const out2 = join(dir, 'jobextract')
      const extracted = ended(`Extract in → ${out2}`)
      await s.request('run', { kind: 'typed', script: ps.jobCmd('Extract', q(join(zip, 'jobzip', 'in')), out2) })
      expect(await extracted).toMatchObject(ok)
      expect(readFileSync(join(out2, 'in', 'f.txt'), 'utf8')).toBe('zipped')
    }, 30000)

    it('reports progress records and stops a running job', async () => {
      const running = waitForJob((j) => j.name === 'pc-test' && j.percent === 40)
      await s.request('run', {
        kind: 'typed',
        script: `Start-ThreadJob -Name pc-test { Write-Progress -Activity Test -Status 'step 2' -PercentComplete 40; Start-Sleep 60 } | Out-Null`,
      })
      const j = await running
      expect(j.state).toBe('Running')
      expect(j.status).toBe('step 2')
      const stopped = waitForJob((x) => x.id === j.id && x.state === 'Stopped')
      await s.request('jobStop', { job: j.id })
      expect((await stopped).state).toBe('Stopped')
    }, 30000)

    it('reports errors of a job', async () => {
      const ro = join(dir, 'ro.txt')
      writeFileSync(ro, 'locked')
      chmodSync(ro, 0o444) // read-only: overwriting it fails inside the job
      // By its whole name: the previous test leaves a stopped "Copy a.txt → …" job behind.
      const done = waitForJob((j) => j.name === `Copy a.txt → ${ro}` && !['Running', 'NotStarted'].includes(j.state))
      // -Force: no question, the overwrite itself fails.
      await s.request('run', { kind: 'typed', script: `Start-PcJob Copy '${join(dir, 'a.txt')}' '${ro}' -Force | Out-Null` })
      const j = await done
      expect(j.state).toBe('Completed')
      expect(j.errors).toBeGreaterThan(0)
      expect(j.error).toBeTruthy()
    }, 30000)
  })

  it('calculates a folder size recursively, hidden files included', async () => {
    const root = join(dir, 'sized')
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'one.bin'), Buffer.alloc(1000))
    writeFileSync(join(root, 'a', 'b', 'two.bin'), Buffer.alloc(234))
    writeFileSync(join(root, 'a', '.hidden'), Buffer.alloc(6))
    const r = await s.request('dirSize', { path: root })
    expect(r).toEqual({ size: 1240, files: 3, dirs: 2 })
    await expect(s.request('dirSize', { path: join(root, 'one.bin') })).rejects.toThrow(/Not a folder/)
  })

  describe('disk usage (#33)', () => {
    let root = ''
    let n = 0
    const KB = 1024
    /** Runs PowerShell silently in the session and returns what it wrote, trimmed. */
    const evaluate = async (expr: string): Promise<string> => {
      const file = join(dir, `usage-eval-${++n}.txt`)
      await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
      return readFileSync(file, 'utf8').trim()
    }
    type Usage = Extract<BridgeEvent, { t: 'usage' }>
    const waitUsage = (walk: number, pred: (e: Usage) => boolean, timeout = 20000): Promise<Usage> =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => {
          s.off('event', on)
          rej(new Error('timeout waiting for a usage event'))
        }, timeout)
        const on = (e: BridgeEvent): void => {
          if (e.t === 'usage' && e.walk === walk && pred(e)) {
            clearTimeout(timer)
            s.off('event', on)
            res(e)
          }
        }
        s.on('event', on)
      })

    beforeAll(() => {
      // big\ 150 KB in 2 files, small\deep\ 1 KB, one.bin 10 KB, a junction to big\ (not followed), a sparse file.
      root = join(dir, 'usage')
      mkdirSync(join(root, 'big'), { recursive: true })
      mkdirSync(join(root, 'small', 'deep'), { recursive: true })
      writeFileSync(join(root, 'big', 'a.bin'), Buffer.alloc(100 * KB, 1))
      writeFileSync(join(root, 'big', 'b.bin'), Buffer.alloc(50 * KB, 1))
      writeFileSync(join(root, 'small', 'deep', 'x.bin'), Buffer.alloc(KB, 1))
      writeFileSync(join(root, 'one.bin'), Buffer.alloc(10 * KB, 1))
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', join(root, 'link'), join(root, 'big')], { stdio: 'ignore' })
      const sparse = join(root, 'sparse.bin')
      writeFileSync(sparse, '')
      execFileSync('fsutil', ['sparse', 'setflag', sparse], { stdio: 'ignore' })
      execFileSync('pwsh', ['-NoProfile', '-Command', `$f = [IO.File]::OpenWrite(${q(sparse)}); $f.SetLength(64MB); $f.Close()`])
    })

    it('Get-PcFolderUsage gives sizes on disk, largest first, without following junctions', async () => {
      type Item = { Name: string; IsFolder: boolean; Size: number; Length: number; Files: number; Folders: number; Percent: number }
      const items = JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Get-PcFolderUsage ${q(root)} | Select-Object Name, IsFolder, Size, Length, Files, Folders, Percent)`)) as Item[]
      const by = new Map(items.map((i) => [i.Name, i]))
      expect([...by.keys()].sort()).toEqual(['big', 'one.bin', 'small', 'sparse.bin'])
      expect(by.get('big')).toMatchObject({ IsFolder: true, Length: 150 * KB, Files: 2, Folders: 0 })
      expect(by.get('big')!.Size).toBeGreaterThanOrEqual(150 * KB)
      expect(by.get('small')).toMatchObject({ Length: KB, Files: 1, Folders: 1 })
      // Sparse: 64 MB long, next to nothing allocated.
      expect(by.get('sparse.bin')!.Length).toBe(64 * 1024 * KB)
      expect(by.get('sparse.bin')!.Size).toBeLessThan(KB * KB)
      expect(items[0].Name).toBe('big')
      for (let i = 1; i < items.length; i++) expect(items[i - 1].Size).toBeGreaterThanOrEqual(items[i].Size)
      const tree = JSON.parse(await evaluate(`Get-PcFolderUsage ${q(root)} -AsTree | ConvertTo-Json -Compress -Depth 6`)) as Item & { Children: (Item & { Children: Item[] })[] }
      expect(tree).toMatchObject({ Files: 5, Folders: 3, Length: 161 * KB + 64 * 1024 * KB })
      expect(tree.Children.find((c) => c.Name === 'small')!.Children.map((c) => c.Name)).toEqual(['deep'])
      const deep = JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Get-PcFolderUsage ${q(root)} -Depth 3 | Select-Object Name)`)) as { Name: string }[]
      expect(deep.map((d) => d.Name)).toContain('x.bin')
      expect(await evaluate(`try { Get-PcFolderUsage HKCU:\\Software } catch { $_.Exception.Message }`)).toMatch(/file-system folders only/)
    }, 30000)

    it('Space (dirSize) uses the same walk: lengths, no junctions', async () => {
      expect(await s.request('dirSize', { path: root })).toEqual({ size: 161 * KB + 64 * 1024 * KB, files: 5, dirs: 3 })
    })

    it('walks in the background, answers by level, syncs, walks again, stops and closes', async () => {
      const started = await s.request('usage', { action: 'start', path: root })
      const walk = started.walk
      await waitUsage(walk, (e) => e.done && !e.running)
      const top = await s.request('usage', { action: 'level', walk, path: root, files: true })
      expect(top.inside).toBe(true)
      expect(top.node).toMatchObject({ files: 5, folders: 3, done: true })
      expect(top.dirs!.map((d) => d.n).sort()).toEqual(['big', 'small'])
      expect(top.files!.map((f) => f.n).sort()).toEqual(['one.bin', 'sparse.bin'])
      const inner = await s.request('usage', { action: 'level', walk, path: join(root, 'small'), files: false })
      expect(inner.dirs).toEqual([expect.objectContaining({ n: 'deep', files: 1, length: KB, done: true })])
      expect((await s.request('usage', { action: 'level', walk, path: dir })).inside).toBe(false)

      // A folder gone and a new one: the listing's names drive the tree.
      rmSync(join(root, 'small'), { recursive: true })
      mkdirSync(join(root, 'fresh'))
      writeFileSync(join(root, 'fresh', 'f.bin'), Buffer.alloc(20 * KB, 1))
      const synced = waitUsage(walk, (e) => !e.running)
      expect((await s.request('usage', { action: 'sync', walk, path: root, names: ['big', 'fresh'] })).changed).toBe(true)
      await synced
      const after = await s.request('usage', { action: 'level', walk, path: root, files: true })
      expect(after.dirs!.map((d) => d.n).sort()).toEqual(['big', 'fresh'])
      expect(after.node).toMatchObject({ files: 5, folders: 2, length: 180 * KB + 64 * 1024 * KB })

      // Ctrl+R on a subfolder: walked again and swapped in.
      writeFileSync(join(root, 'big', 'c.bin'), Buffer.alloc(30 * KB, 1))
      const again = waitUsage(walk, (e) => !e.running)
      expect((await s.request('usage', { action: 'refresh', walk, path: join(root, 'big') })).started).toBe(true)
      await again
      const big = await s.request('usage', { action: 'level', walk, path: root })
      expect(big.dirs!.find((d) => d.n === 'big')).toMatchObject({ files: 3, length: 180 * KB })
      expect(big.node).toMatchObject({ files: 6, length: 210 * KB + 64 * 1024 * KB })

      await s.request('usage', { action: 'stop', walk })
      await s.request('usage', { action: 'close', walk })
      await expect(s.request('usage', { action: 'level', walk, path: root })).rejects.toThrow(/unknown walk/)
      await expect(s.request('usage', { action: 'start', path: join(root, 'one.bin') })).rejects.toThrow(/Not a folder/)
    }, 30000)
  })

  it('tells where a .lnk shortcut points (#134)', async () => {
    const root = join(dir, 'links')
    mkdirSync(join(root, 'target dir'), { recursive: true })
    writeFileSync(join(root, 'doc.txt'), 'x')
    mkdirSync(join(root, 'gone'))
    const make = (lnk: string, target: string): string =>
      `$l = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(join(root, lnk))}); $l.TargetPath = ${q(target)}; $l.Save()`
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', [
      make('folder.lnk', join(root, 'target dir')),
      make('file.lnk', join(root, 'doc.txt')),
      make('gone.lnk', join(root, 'gone')),
    ].join('; ')], { stdio: 'pipe' })
    rmSync(join(root, 'gone'), { recursive: true })
    expect(await s.request('shortcut', { path: join(root, 'folder.lnk') })).toEqual({ target: join(root, 'target dir'), kind: 'folder' })
    expect(await s.request('shortcut', { path: join(root, 'file.lnk') })).toEqual({ target: join(root, 'doc.txt'), kind: 'file' })
    expect(await s.request('shortcut', { path: join(root, 'gone.lnk') })).toEqual({ target: join(root, 'gone'), kind: 'missing' })
    await expect(s.request('shortcut', { path: join(root, 'none.lnk') })).rejects.toThrow(/Cannot find/)
  }, 30000)

  describe('administrator', () => {
    const sid = '*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)'

    it('reports "access denied" of a typed command, and only that', async () => {
      const locked = join(dir, 'locked')
      mkdirSync(locked)
      const deny = `icacls ${q(locked)} /deny "${sid}:(OI)(CI)(W)" | Out-Null`
      expect((await s.request('run', { kind: 'typed', script: deny }))?.success).toBe(true)
      try {
        const r = await s.request('run', { kind: 'typed', script: ps.copyCmd(q(join(dir, 'a.txt')), locked) })
        expect(r).toMatchObject({ success: false, denied: true })
        const missing = await s.request('run', { kind: 'typed', script: `Get-Item -LiteralPath ${q(join(dir, 'nope'))}` })
        expect(missing).toMatchObject({ success: false, denied: false })
        // An older denied error in $Error does not count for the next command.
        expect(await s.request('run', { kind: 'typed', script: "'fine'" })).toMatchObject({ success: true, denied: false })
        // Win32's "access denied" inside another exception (Stop-Process, PriorityClass) counts; another code does not.
        const w32 = (code: number): string => `Write-Error -Exception ([System.Management.Automation.RuntimeException]::new('x', [ComponentModel.Win32Exception]::new(${code})))`
        expect(await s.request('run', { kind: 'typed', script: w32(5) })).toMatchObject({ success: false, denied: true })
        expect(await s.request('run', { kind: 'typed', script: w32(2) })).toMatchObject({ success: false, denied: false })
      } finally {
        await s.request('run', { kind: 'typed', script: `icacls ${q(locked)} /remove:d "${sid}" | Out-Null` })
      }
    }, 30000)

    it('runs Invoke-PcAdmin in the helper: output, warnings, errors, progress, location, selection', async () => {
      const events: BridgeEvent[] = []
      const on = (e: BridgeEvent): void => void ((e.t === 'admin' || e.t === 'progress') && events.push(e))
      s.on('event', on)
      s.setSelection(
        { dir, provider: 'FileSystem', selected: [join(dir, 'a.txt')], cursor: join(dir, 'a.txt') },
        { dir: join(dir, 'sub'), provider: 'FileSystem', selected: [], cursor: null },
      )
      await s.request('cd', { path: dir })
      const mark = out.length
      const r = await s.request('run', {
        kind: 'typed',
        script: [
          'Invoke-PcAdmin {',
          ' "helper-pid:$PID loc:$((Get-Location).Path) sel:$($sel.Name) target:$target"',
          " Write-Warning 'admin-warning'; Write-Host 'admin-host'",
          " Write-Progress -Activity AdminAct -Status working -PercentComplete 40; Start-Sleep -Milliseconds 600",
          " Remove-ItemToRecycleBin -LiteralPath nope.txt",
          '}',
        ].join('\n'),
      })
      s.off('event', on)
      expect(r?.success).toBe(false) // the error from the helper sets $? like a local one
      const text = out.slice(mark).replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[A-Za-z]', 'g'), '')
      expect(text).toContain(`loc:${dir} sel:a.txt target:${join(dir, 'sub')}`)
      expect(text).toContain('WARNING: admin-warning')
      expect(text).toContain('admin-host')
      expect(text).toMatch(/nope\.txt/)
      const pid = /helper-pid:(\d+)/.exec(text)?.[1]
      expect(Number(pid)).toBeGreaterThan(0)
      expect(Number(pid)).not.toBe(mainPid)
      expect(events.find((e) => e.t === 'admin')).toEqual({ t: 'admin', running: true })
      expect(events.some((e) => e.t === 'progress' && e.bars.some((b) => b.activity === 'AdminAct' && b.percent === 40))).toBe(true)

      // The helper stays: the second command runs in the same process.
      const again = out.length
      expect((await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { "again:$PID" }' }))?.success).toBe(true)
      expect(out.slice(again)).toContain(`again:${pid}`)
    }, 40000)

    it('relays overwrite questions from the helper to the app', async () => {
      const src = join(dir, 'adminow')
      mkdirSync(join(src, 'dst'), { recursive: true })
      writeFileSync(join(src, 'a.txt'), 'new')
      writeFileSync(join(src, 'dst', 'a.txt'), 'old')
      const asked: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer: 'overwrite' })
      }
      s.on('event', on)
      try {
        const r = await s.request('run', { kind: 'typed', script: ps.adminCmd(ps.copyCmd(q(join(src, 'a.txt')), join(src, 'dst'))) })
        expect(r?.success).toBe(true)
        expect(asked).toEqual([join(src, 'dst', 'a.txt')])
        expect(readFileSync(join(src, 'dst', 'a.txt'), 'utf8')).toBe('new')
      } finally {
        s.off('event', on)
      }
    }, 40000)

    it('stops a running elevated command on Ctrl+C and ends the helper on Stop-PcAdmin', async () => {
      const started = Date.now()
      const run = s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { Start-Sleep -Seconds 20; "not-reached" }' })
      await waitFor(s, 'busy')
      await new Promise((res) => setTimeout(res, 800))
      s.write('\x03')
      await run
      expect(Date.now() - started).toBeLessThan(10000)

      const ended = waitFor(s, 'admin')
      expect((await s.request('run', { kind: 'typed', script: 'Stop-PcAdmin' }))?.success).toBe(true)
      expect(await ended).toEqual({ t: 'admin', running: false })
      // The next call starts a new helper.
      const mark = out.length
      expect((await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { "restarted" }' }))?.success).toBe(true)
      expect(out.slice(mark)).toContain('restarted')
      await s.request('run', { kind: 'typed', script: 'Stop-PcAdmin' })
    }, 40000)
  })

  describe('progress', () => {
    it('sends nested progress bars to the app and removes completed ones', async () => {
      const seen: ProgressBar[][] = []
      const on = (e: BridgeEvent): void => {
        if (e.t === 'progress') seen.push(e.bars)
      }
      s.on('event', on)
      const r = await s.request('run', {
        kind: 'typed',
        script: [
          "Write-Progress -Id 1 -Activity Outer -Status 'step one' -PercentComplete 30",
          'Write-Progress -Id 2 -ParentId 1 -Activity Inner -CurrentOperation file.txt -SecondsRemaining 9 -PercentComplete 50',
          'Start-Sleep -Milliseconds 700',
          'Write-Progress -Id 2 -Activity Inner -Completed',
          'Start-Sleep -Milliseconds 700',
          'Write-Progress -Id 1 -Activity Outer -Completed',
          'Start-Sleep -Milliseconds 500',
        ].join('; '),
      })
      s.off('event', on)
      expect(r?.success).toBe(true)
      const both = seen.find((b) => b.length === 2)
      expect(both?.map((b) => [b.activity, b.depth, b.percent])).toEqual([
        ['Outer', 0, 30],
        ['Inner', 1, 50],
      ])
      expect(both?.[0].status).toBe('step one')
      expect(both?.[1]).toMatchObject({ operation: 'file.txt', seconds: 9 })
      const afterInner = seen.findIndex((b) => b.length === 1 && b[0].activity === 'Outer')
      expect(afterInner).toBeGreaterThan(seen.indexOf(both!))
      expect(seen.at(-1)).toEqual([])
    }, 20000)

    it('clears bars of a command that never completed them at the prompt', async () => {
      const cleared = new Promise<void>((res) => {
        let had = false
        const on = (e: BridgeEvent): void => {
          if (e.t !== 'progress') return
          if (e.bars.length > 0) had = true
          else if (had) {
            s.off('event', on)
            res()
          }
        }
        s.on('event', on)
      })
      await s.request('run', { kind: 'typed', script: "Write-Progress -Activity Dangling -PercentComplete 10; Start-Sleep -Milliseconds 400" })
      await cleared
    }, 20000)

    it('keeps the rest of the host working through the wrapper', async () => {
      const t = join(dir, 'transcript.txt')
      const r = await s.request('run', {
        kind: 'typed',
        script: `Start-Transcript -LiteralPath '${t}' | Out-Null; Write-Host -ForegroundColor Red 'hosted-red'; 'transcribed-line'; Stop-Transcript | Out-Null`,
      })
      expect(r?.success).toBe(true)
      const text = readFileSync(t, 'utf8')
      expect(text).toContain('transcribed-line')
      expect(text).toContain('hosted-red')
    }, 20000)
  })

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
    const doc = readFileSync(resolve(__dirname, '../docs/plugins.md'), 'utf8')
    const ref = doc.slice(doc.indexOf('## API reference'), doc.indexOf('### What is private'))
    const documented = [...new Set([...ref.matchAll(/(?:^|`)([A-Z][a-z]+-(?:Pc[A-Za-z]+|ItemToRecycleBin))\b/gm)].map((m) => m[1]))].sort()
    expect(actual).toContain('Set-PcKey')
    expect(actual).toEqual(documented)
  })

  it('documents every UI action id', () => {
    const doc = readFileSync(resolve(__dirname, '../docs/plugins.md'), 'utf8')
    const block = doc.slice(doc.indexOf('#### UI action ids')).split('```')[1]
    // The action table (createActions in store/actions.ts), read as text: the store needs a DOM to load.
    const src = readFileSync(resolve(__dirname, '../src/renderer/src/store/actions.ts'), 'utf8')
    const table = src.slice(src.indexOf('export function createActions'))
    const ids = [...new Set([...table.slice(0, table.search(/\r?\n}/)).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]))]
    expect(ids).toContain('cursorUp')
    expect(block.split(/\s+/).filter(Boolean).sort()).toEqual(ids.sort())
  })

  it('makes gallery thumbnails and type icons, cached as PNGs (#163)', async () => {
    const pics = join(dir, 'thumbs')
    mkdirSync(pics, { recursive: true })
    cpSync(resolve(__dirname, '../resources/icon.png'), join(pics, 'mark.png'))
    writeFileSync(join(pics, 'note.txt'), 'text')
    const items = [
      { path: join(pics, 'mark.png'), kind: 'file' as const },
      { path: join(pics, 'note.txt'), kind: 'file' as const },
      { path: 'clip.mp4', kind: 'ext' as const },
      { path: 'folder', kind: 'dir' as const },
      { path: join(pics, 'gone.png'), kind: 'file' as const },
    ]
    const r = await s.request('thumbs', { items, size: 100 })
    expect(r.size).toBe(128)
    const [png, txt, ext, folder, gone] = r.thumbs
    for (const t of [png, txt, ext, folder]) {
      expect(t).toMatch(/\\pwshCommander\\thumbs\\[^\\]+\.png$/i)
      expect(readFileSync(t!).subarray(1, 4).toString()).toBe('PNG')
    }
    expect(png).not.toBe(txt) // the image's own thumbnail, not the type's icon
    expect(txt).toMatch(/\\icon-[^\\]+\.png$/)
    expect(gone).toBeNull()
    // The same file again comes from the cache; a changed one gets a new thumbnail.
    expect((await s.request('thumbs', { items: items.slice(0, 1), size: 100 })).thumbs[0]).toBe(png)
    const later = new Date(Date.now() + 60_000) // same bytes, a new time
    utimesSync(join(pics, 'mark.png'), later, later)
    expect((await s.request('thumbs', { items: items.slice(0, 1), size: 100 })).thumbs[0]).not.toBe(png)
    await expect(s.request('thumbs', { items: Array.from({ length: 65 }, () => items[3]), size: 64 })).rejects.toThrow(/64/)
  })

  it('keeps thumbnails the right way up (#163)', async () => {
    // A picture red above, blue below; its thumbnail must keep red on top (the shell's bitmaps are top-down).
    mkdirSync(join(dir, 'thumbs'), { recursive: true })
    const pic = join(dir, 'thumbs', 'updown.png')
    const pixel = (file: string, where: string): string =>
      execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing; $b = [System.Drawing.Bitmap]::new(${q(file)}); $c = $b.GetPixel([int]($b.Width / 2), [int](${where})); $b.Dispose(); "$($c.R),$($c.G),$($c.B)"`], { encoding: 'utf8' }).trim()
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing; $b = [System.Drawing.Bitmap]::new(200, 200); $g = [System.Drawing.Graphics]::FromImage($b); $g.FillRectangle([System.Drawing.Brushes]::Red, 0, 0, 200, 100); $g.FillRectangle([System.Drawing.Brushes]::Blue, 0, 100, 200, 100); $g.Dispose(); $b.Save(${q(pic)}); $b.Dispose()`])
    const [thumb] = (await s.request('thumbs', { items: [{ path: pic, kind: 'file' }], size: 128 })).thumbs
    expect(thumb).toBeTruthy()
    expect(pixel(thumb!, '$b.Height / 4')).toBe('255,0,0')
    expect(pixel(thumb!, '$b.Height * 3 / 4')).toBe('0,0,255')
  })

  it('reads a file head for the viewer', async () => {
    const h = await s.request('read', { path: join(dir, 'a.txt') })
    expect(h.text).toBe('hello')
    expect(h.binary).toBe(false)
  })

  it('reads bytes at an offset for the hex view, on disk and in a zip (#164)', async () => {
    const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) & 0xff))
    const bin = join(dir, 'hex.bin')
    writeFileSync(bin, bytes)
    const at = (r: { data: string }): Buffer => Buffer.from(r.data, 'base64')
    const r = await s.request('readRange', { path: bin, offset: 70_000, length: 16 })
    expect(r).toMatchObject({ path: bin, size: 200_000, offset: 70_000 })
    expect(at(r)).toEqual(bytes.subarray(70_000, 70_016))
    // At the end: what is there; past it: nothing.
    expect(at(await s.request('readRange', { path: bin, offset: 199_990, length: 100 }))).toEqual(bytes.subarray(199_990))
    expect((await s.request('readRange', { path: bin, offset: 300_000, length: 10 })).data).toBe('')
    await expect(s.request('readRange', { path: bin, offset: 0, length: 262_145 })).rejects.toThrow(/length/)
    await expect(s.request('readRange', { path: bin, offset: -1, length: 1 })).rejects.toThrow(/offset/)
    await expect(s.request('readRange', { path: join(dir, 'nope.bin'), offset: 0, length: 1 })).rejects.toThrow(/Not a file/)
    // A deflated zip entry: forward (the open entry continues), then back (opened again), then to its end.
    const zip = join(dir, 'hex.zip')
    expect((await s.request('run', { kind: 'typed', script: `Compress-Archive -LiteralPath ${q(bin)} -DestinationPath ${q(zip)}` }))?.success).toBe(true)
    const entry = join(zip, 'hex.bin')
    for (const offset of [0, 150_000, 65_536, 199_999]) {
      const e = await s.request('readRange', { path: entry, offset, length: 64 })
      expect(e).toMatchObject({ path: entry, size: 200_000, offset })
      expect(at(e)).toEqual(bytes.subarray(offset, offset + 64))
    }
  }, 30000)

  it('finds bytes and text for the hex view across windows, backwards, in a zip, and stops in time (#165)', async () => {
    // 3 MiB of zeros with markers: one across the first 1 MiB window's edge, text in Windows-1252 and UTF-16LE.
    const MiB = 1 << 20
    const bytes = Buffer.alloc(3 * MiB)
    const marker = Buffer.from([0xde, 0xad, 0xbe, 0xef])
    marker.copy(bytes, MiB - 2)
    marker.copy(bytes, 2 * MiB + 5)
    Buffer.from('Ünïcode', 'latin1').copy(bytes, 100)
    Buffer.from('ÜNÏCODE', 'utf16le').copy(bytes, 3 * MiB - 50)
    const bin = join(dir, 'find.bin')
    writeFileSync(bin, bytes)
    const b64 = (b: Buffer): string => b.toString('base64')
    const find = (path: string, patterns: Buffer[], from: number, more: { back?: boolean; ignoreCase?: boolean; budgetMs?: number } = {}) =>
      s.request('findBytes', { path, patterns: patterns.map(b64), from, ...more })
    expect(await find(bin, [marker], 0)).toMatchObject({ path: bin, size: 3 * MiB, offset: MiB - 2, index: 0, stopped: false })
    expect((await find(bin, [marker], MiB - 1)).offset).toBe(2 * MiB + 5)
    expect((await find(bin, [marker], 2 * MiB + 6)).offset).toBeNull()
    // Backwards: the last match starting before `from`.
    expect((await find(bin, [marker], 3 * MiB, { back: true })).offset).toBe(2 * MiB + 5)
    expect((await find(bin, [marker], 2 * MiB + 5, { back: true })).offset).toBe(MiB - 2)
    expect((await find(bin, [marker], MiB - 2, { back: true })).offset).toBeNull()
    // Text, any case, either encoding: the nearest match and which pattern it was.
    const text = [Buffer.from('ünïcode', 'latin1'), Buffer.from('ünïcode', 'utf16le')]
    expect(await find(bin, text, 0, { ignoreCase: true })).toMatchObject({ offset: 100, index: 0 })
    expect(await find(bin, text, 101, { ignoreCase: true })).toMatchObject({ offset: 3 * MiB - 50, index: 1 })
    expect((await find(bin, text, 101)).offset).toBeNull()
    // Out of time: no answer, and where a search on would start.
    const stopped = await find(bin, [Buffer.from('nowhere')], 0, { budgetMs: 0 })
    expect(stopped).toMatchObject({ offset: null, stopped: true })
    expect(stopped.reached).toBeGreaterThan(0)
    expect(stopped.reached).toBeLessThan(3 * MiB)
    const back = await find(bin, [Buffer.from('nowhere')], 3 * MiB, { back: true, budgetMs: 0 })
    expect(back).toMatchObject({ offset: null, stopped: true })
    expect(back.reached).toBeGreaterThan(0)
    await expect(find(bin, [], 0)).rejects.toThrow(/patterns/)
    await expect(find(bin, [Buffer.alloc(257)], 0)).rejects.toThrow(/patterns/)
    // A zip entry (its stream cannot seek): forward, and backward by reading up to `from`.
    const zip = join(dir, 'find.zip')
    expect((await s.request('run', { kind: 'typed', script: `Compress-Archive -LiteralPath ${q(bin)} -DestinationPath ${q(zip)}` }))?.success).toBe(true)
    const entry = join(zip, 'find.bin')
    expect((await find(entry, [marker], MiB)).offset).toBe(2 * MiB + 5)
    expect((await find(entry, [marker], 3 * MiB, { back: true })).offset).toBe(2 * MiB + 5)
    expect((await find(entry, [marker], 2 * MiB, { back: true })).offset).toBe(MiB - 2)
  }, 60000)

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

  describe('agent ops', () => {
    it('find op finds files by name and text, and reports more', async () => {
      const root = join(dir, 'agentfind')
      mkdirSync(root)
      writeFileSync(join(root, 'one.log'), 'needle here')
      writeFileSync(join(root, 'two.log'), 'nothing')
      writeFileSync(join(root, 'three.txt'), 'needle too')
      const all = await s.request('find', { paths: [root], names: ['*.log'] })
      expect(all.items.map((i) => i.p).sort()).toEqual([join(root, 'one.log'), join(root, 'two.log')])
      expect(all.more).toBe(false)
      expect(all.items[0]).toMatchObject({ d: false })
      const one = await s.request('find', { paths: [root], max: 1 })
      expect(one.items).toHaveLength(1)
      expect(one.more).toBe(true)
      const text = await s.request('find', { paths: [root], text: 'needle' })
      expect(text.items.map((i) => i.p).sort()).toEqual([join(root, 'one.log'), join(root, 'three.txt')])
    })

    it('stops a find that runs past its time limit, and listings still answer', async () => {
      const t0 = Date.now()
      await expect(
        s.request('find', { paths: [process.env.SystemRoot ?? 'C:\\Windows'], text: 'zz-never-there-zz', timeoutMs: 400 }),
      ).rejects.toThrow(/stopped after/)
      expect(Date.now() - t0).toBeLessThan(10_000)
      expect((await s.request('list', { path: dir })).items.length).toBeGreaterThan(0)
    })

    it('checkScript reports parse errors with their position', async () => {
      const bad = await s.request('checkScript', { script: "Get-ChildItem -LiteralPath 'C:\\x' |\n  Where-Object { $_.Length -gt (" })
      expect(bad.errors.length).toBeGreaterThan(0)
      expect(bad.errors[0]).toMatchObject({ line: 2 })
      expect(bad.errors[0].message).toBeTruthy()
      const good = await s.request('checkScript', { script: "Get-ChildItem -LiteralPath 'C:\\x' -File" })
      expect(good.errors).toEqual([])
    })

    it('checkScript runs PSScriptAnalyzer when it is installed', async () => {
      const r = await s.request('checkScript', { script: 'gci | % { $_.Name }' })
      expect(r.errors).toEqual([])
      if (r.analyzer) expect(r.warnings.map((w) => w.rule)).toContain('PSAvoidUsingCmdletAliases')
      else expect(r.warnings).toEqual([])
    }, 60000)

    it('checkScript tags deleting, forcing, recursion, admin, overwrites and system changes from the syntax tree', async () => {
      const tags = async (script: string): Promise<string[]> => (await s.request('checkScript', { script })).tags
      expect(await tags("Get-ChildItem -LiteralPath 'C:\\x' -Recurse")).toEqual([])
      expect(await tags("rm -r -fo 'C:\\x'")).toEqual(['deletes', 'force', 'recursive'])
      expect(await tags("[IO.File]::Delete('C:\\x')")).toEqual(['deletes'])
      expect(await tags("[System.IO.Directory]::Delete('C:\\x', $true)")).toEqual(['deletes'])
      expect(await tags('cmd /c del C:\\x')).toEqual(['deletes'])
      expect(await tags('Clear-RecycleBin -Force')).toEqual(['deletes', 'force'])
      expect(await tags('Invoke-PcAdmin { Get-Date }')).toEqual(['admin'])
      expect(await tags("Start-Process pwsh -Verb RunAs")).toEqual(['admin'])
      expect(await tags("'x' | Set-Content -LiteralPath 'C:\\x'")).toEqual(['overwrites'])
      expect(await tags("Get-Date > 'C:\\x.txt'")).toEqual(['overwrites'])
      expect(await tags("Get-Date >> 'C:\\x.txt'")).toEqual([])
      expect(await tags('Stop-Process -Name notepad')).toEqual(['system'])
    })

    it('help op takes only command names', async () => {
      await expect(s.request('help', { name: 'C:\\temp\\evil.ps1' })).rejects.toThrow(/not a command name/)
      await expect(s.request('help', { name: 'Get-*' })).rejects.toThrow(/not a command name/)
    })

    it('a non-numeric $LASTEXITCODE does not break the prompt', async () => {
      let prompt = waitFor(s, 'prompt')
      const r = await s.request('run', { kind: 'typed', script: "$global:LASTEXITCODE = 'abc'" })
      expect(r?.success).toBe(true)
      await prompt
      prompt = waitFor(s, 'prompt')
      expect((await s.request('run', { kind: 'typed', script: 'Get-Item -LiteralPath C:\\nope-abc' }))?.success).toBe(false)
      expect((await prompt).lastError?.message).toMatch(/nope-abc/)
      await s.request('run', { kind: 'typed', script: '$global:LASTEXITCODE = 0' })
    }, 30000)

    it('help op returns syntax and help for Get-ChildItem and Find-PcItem', async () => {
      const gci = await s.request('help', { name: 'Get-ChildItem' })
      expect(gci).toMatchObject({ name: 'Get-ChildItem', kind: 'Cmdlet' })
      expect(gci.text).toMatch(/-LiteralPath/)
      const find = await s.request('help', { name: 'Find-PcItem' })
      expect(find.text).toMatch(/-Text/)
      await expect(s.request('help', { name: 'No-SuchCommandXyz' })).rejects.toThrow(/not found/i)
    })

    it('agentCaps lists the pwshCommander cmdlets with their syntax', async () => {
      const caps = await s.request('agentCaps', {})
      expect(caps.cmdlets).toMatch(/Copy-PcItem .*-Destination/)
      expect(caps.cmdlets).toMatch(/Find-PcItem/)
      expect(caps.cmdlets).toMatch(/Start-PcJob/)
      expect(caps.cmdlets).toMatch(/Remove-ItemToRecycleBin/)
    })

    it('reports the last error with the prompt', async () => {
      let prompt = waitFor(s, 'prompt')
      const r = await s.request('run', { kind: 'typed', script: "Get-Item -LiteralPath 'C:\\nope-xyz'" })
      expect(r?.success).toBe(false)
      const failed = await prompt
      expect(failed.lastError?.message).toMatch(/nope-xyz/)
      expect(failed.lastError?.id).toMatch(/PathNotFound/)
      expect(failed.lastError?.line).toMatch(/Get-Item/)
      // An empty line runs nothing: $? is still false, but there is no new error to report.
      prompt = waitFor(s, 'prompt')
      await s.request('run', { kind: 'typed', script: '' })
      expect((await prompt).lastError ?? null).toBeNull()
      // A native program that fails leaves no error record: its exit code is reported.
      prompt = waitFor(s, 'prompt')
      await s.request('run', { kind: 'typed', script: 'cmd.exe /c exit 3' })
      expect((await prompt).lastError).toMatchObject({ message: 'The command failed (exit code 3).', line: 'cmd.exe /c exit 3' })
      prompt = waitFor(s, 'prompt')
      await s.request('run', { kind: 'typed', script: "'ok' | Out-Null" })
      expect((await prompt).lastError ?? null).toBeNull()
    })
  })
})

// Plugin packages: a session of its own, started with shipped and user plugin folders.
describe('plugins', () => {
  let s: PwshSession
  let root: string
  let out = ''
  let n = 0

  /** Writes <root>/<folder>/plugin.psd1 and the entry script; returns the plugin folder. */
  function makePlugin(parent: string, folder: string, manifest: Record<string, string>, entry: string[] = []): string {
    const d = join(parent, folder)
    mkdirSync(d, { recursive: true })
    const m = { EntryScript: 'entry.ps1', ApiVersion: '1.0', Version: '1.0.0', Name: folder, ...manifest }
    const body = Object.entries(m)
      .map(([k, v]) => `  ${k} = ${q(v)}`)
      .join('\r\n')
    writeFileSync(join(d, 'plugin.psd1'), `@{\r\n${body}\r\n}\r\n`)
    if (m.EntryScript === 'entry.ps1') writeFileSync(join(d, 'entry.ps1'), entry.join('\r\n'))
    return d
  }

  interface Discovered {
    Name: string
    Version: string
    Dir: string
    EntryScript: string
    Source: string
    Status: string
    Message: string | null
  }

  /** Plugins.Discover run in the session, its result read back as JSON. */
  async function discover(shipped: string | null, user: string | null, disabled: string[] = [], app = '1.2.0'): Promise<Discovered[]> {
    const file = join(root, `discover-${++n}.json`)
    const arg = (v: string | null): string => (v === null ? '$null' : q(v))
    const script = `ConvertTo-Json -Depth 4 -InputObject @([PwshCommander.Bridge.Plugins]::Discover(${arg(shipped)}, ${arg(user)}, @(${disabled.map(q).join(', ')}), ${q(app)})) | Set-Content -LiteralPath ${q(file)}`
    await s.request('run', { kind: 'silent', script })
    return JSON.parse(readFileSync(file, 'utf8')) as Discovered[]
  }

  const fresh = (): { shipped: string; user: string } => {
    const d = join(root, `case-${++n}`)
    return { shipped: join(d, 'shipped'), user: join(d, 'user') }
  }

  let shippedDir: string
  let userDir: string
  let startupKeys: PcKeysDef | null = null
  let startupPlugins: PluginInfo[] | null = null

  /** Reloads keys.ps1 and the plugins; resolves with the keys and plugins events it sends. */
  async function reload(disabled: string[] = []): Promise<{ def: PcKeysDef; plugins: PluginInfo[] }> {
    const keys = waitFor(s, 'keys')
    const plugins = waitFor(s, 'plugins')
    const t0 = Date.now()
    await s.request('run', { kind: 'silent', script: `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys` })
    const t1 = Date.now()
    try {
      return { def: (await keys).def, plugins: (await plugins).plugins }
    } catch (e) {
      throw new Error(`${(e as Error).message} (the reload request took ${t1 - t0} ms); terminal:\n${out.slice(-3000)}`)
    }
  }

  /** Runs PowerShell silently in the session and returns what it wrote, trimmed. */
  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-plugins-')))
    shippedDir = join(root, 'shipped')
    userDir = join(root, 'user')
    makePlugin(shippedDir, 'Sample', {}, ["function Get-PcSample { 'shipped' }", 'Add-PcCommand sample { Get-PcSample }'])
    makePlugin(shippedDir, 'Rooted', {}, ['$script:pcRootedDir = $PcPlugin.Dir', 'function Get-PcRooted { $pcRootedDir }'])
    makePlugin(shippedDir, 'Probe', {}, ['Add-Content -LiteralPath (Join-Path $PcPlugin.Dir loads.txt) "$PID $([runspace]::DefaultRunspace.InstanceId)"'])
    makePlugin(userDir, 'Broken', {}, ['function Get-PcBroken { 1 }', "throw 'boom'", 'Set-PcKey Ctrl+Banana copy', 'Add-PcCommand afterBoom { 1 }'])
    // Invoke-PcAdmin starts its helper without a UAC prompt.
    process.env.PWSHCMD_ADMIN_NOELEVATE = '1'
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shippedDir, pluginsPath: userDir })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'keys' && !startupKeys) startupKeys = e.def
      if (e.t === 'plugins' && !startupPlugins) startupPlugins = e.plugins
    })
    const hello = waitFor(s, 'hello', 30000)
    const keys = waitFor(s, 'keys', 30000)
    await s.start()
    sessionPid = (
      await hello.catch((e: Error) => {
        throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
      })
    ).pid
    await keys
  }, 40000)

  let sessionPid = 0
  /** Lines "<pid> <runspace id>" the Probe plugin wrote, one per place that loaded it. */
  const probeLoads = (): string[] =>
    existsSync(join(shippedDir, 'Probe', 'loads.txt'))
      ? readFileSync(join(shippedDir, 'Probe', 'loads.txt'), 'utf8').split(/\r?\n/).filter(Boolean)
      : []

  describe('listing pool', () => {
    it('lists a plugin drive asked for right after start (a panel restored to it)', async () => {
      const shipped = join(root, 'early-shipped')
      makePlugin(shipped, 'Early', {}, ["Register-PcDrive Early -List { param($Path) [pscustomobject]@{ Name = 'one' } }"])
      const e = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shipped, pluginsPath: join(root, 'early-none') })
      try {
        const hello = waitFor(e, 'hello', 30000)
        await e.start()
        await hello
        const listing = (await e.request('list', { path: 'Early:\\' })) as Listing
        expect(listing.items.map((i) => i.n)).toEqual(['one'])
      } finally {
        e.dispose()
      }
    }, 40000)

    it('lists without waiting once the plugins never arrived (init.ps1 stopped before loading them)', async () => {
      // A copy of the bridge whose init.ps1 fails where startup.ps1 would, before the plugins are published.
      const broken = join(root, 'bridge-broken')
      cpSync(bridgeDir, broken, { recursive: true })
      const init = join(broken, 'init.ps1')
      writeFileSync(init, readFileSync(init, 'utf8').replace('. $__pcLoadKeys\r\n', "throw 'startup.ps1 failed'\r\n").replace('. $__pcLoadKeys\n', "throw 'startup.ps1 failed'\n"))
      const e = new PwshSession({ bridgeDir: broken, cwd: root, cols: 120, rows: 30, shippedPluginsPath: join(root, 'none-s'), pluginsPath: join(root, 'none-u') })
      try {
        const hello = waitFor(e, 'hello', 30000)
        await e.start()
        await hello
        await e.request('list', { path: root }) // waits for the plugins, at most 15 s
        const t = Date.now()
        await e.request('list', { path: root })
        expect(Date.now() - t).toBeLessThan(5000)
      } finally {
        e.dispose()
      }
    }, 60000)

    it('loads plugins in pool runspaces', async () => {
      // The pool is replaced in the background after the plugins load: wait for its runspace.
      const here = (): string[][] =>
        probeLoads()
          .map((l) => l.split(' '))
          .filter(([pid]) => Number(pid) === sessionPid)
      for (let i = 0; i < 50 && here().length < 2; i++) {
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 200))
      }
      const loads = here()
      // The main session and at least one pool runspace, each with its own runspace.
      expect(loads.length).toBeGreaterThanOrEqual(2)
      expect(new Set(loads.map(([, id]) => id)).size).toBeGreaterThanOrEqual(2)
    }, 20000)

    it('pool keeps listing with a broken plugin', async () => {
      const l = await s.request('list', { path: shippedDir })
      expect(l.items.map((i) => i.n)).toEqual(expect.arrayContaining(['Probe', 'Rooted', 'Sample']))
    })

    it('reloading unchanged plugins keeps the pool; editing one replaces it', async () => {
      const count = (): number => probeLoads().filter((l) => Number(l.split(' ')[0]) === sessionPid).length
      // Let the pool settle (it may still be opening runspaces from an earlier reload).
      let last = -1
      while (last !== count()) {
        last = count()
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 1000))
      }
      await reload()
      await new Promise((r) => setTimeout(r, 1500))
      await s.request('list', { path: root })
      // Only the main session loaded the plugins again.
      expect(count()).toBe(last + 1)
      writeFileSync(join(shippedDir, 'Probe', 'entry.ps1'), `${readFileSync(join(shippedDir, 'Probe', 'entry.ps1'), 'utf8')}\r\n# edited`)
      await reload()
      for (let i = 0; i < 50 && count() < last + 3; i++) {
        await s.request('list', { path: root })
        await new Promise((r) => setTimeout(r, 200))
      }
      expect(count()).toBeGreaterThanOrEqual(last + 3)
    }, 60000)

    it('reload during a listing', async () => {
      const big = join(root, 'big')
      mkdirSync(big)
      for (let i = 0; i < 4000; i++) writeFileSync(join(big, `f${i}.txt`), 'x')
      const listing = s.request('list', { path: big, format: true })
      // A changed plugin, so the reload replaces the pool.
      writeFileSync(join(shippedDir, 'Probe', 'entry.ps1'), `${readFileSync(join(shippedDir, 'Probe', 'entry.ps1'), 'utf8')}\r\n# again`)
      await reload()
      expect((await listing).items.length).toBe(4000)
      expect((await s.request('list', { path: root })).items.length).toBeGreaterThan(0)
    }, 60000)
  })

  describe('loader scope and safety', () => {
    /** Adds user plugins, reloads, runs `check`, then removes them and reloads again. */
    async function withPlugins(plugins: Record<string, string[]>, check: (r: { def: PcKeysDef; plugins: PluginInfo[] }) => Promise<void>): Promise<void> {
      const dirs = Object.entries(plugins).map(([name, entry]) => makePlugin(userDir, name, {}, entry))
      try {
        await check(await reload())
      } finally {
        for (const d of dirs) rmSync(d, { recursive: true, force: true })
        await reload()
      }
    }

    it('keeps aliases and drives a plugin creates; its plain variables stay private', async () => {
      await s.request('run', { kind: 'silent', script: "$global:pcShared = 'user'" })
      await withPlugins(
        {
          Scoped: [
            'Set-Alias pcScopedAlias Get-Date',
            'New-PSDrive -Name PcScopedDrive -PSProvider FileSystem -Root $PcPlugin.Dir | Out-Null',
            "$pcShared = 'plugin'",
            "$script:pcScopedKept = 'kept'",
          ],
        },
        async ({ def }) => {
          expect(def.errors).not.toEqual(expect.arrayContaining([expect.stringContaining('Scoped')]))
          expect(await evaluate('(Get-Alias pcScopedAlias).Definition')).toBe('Get-Date')
          expect(await evaluate('(Get-PSDrive PcScopedDrive).Root')).toBe(join(userDir, 'Scoped'))
          expect(await evaluate('$global:pcShared')).toBe('user')
          expect(await evaluate('$pcScopedKept')).toBe('kept')
        },
      )
    }, 30000)

    it('keeps aliases keys.ps1 defines, on reload too', async () => {
      const file = join(root, 'keys-alias.ps1')
      writeFileSync(file, 'Set-Alias pcKeysAlias Get-Location')
      await s.request('run', { kind: 'silent', script: `$global:__pcKeysPath = ${q(file)}; . $__pcLoadKeys` })
      try {
        expect(await evaluate('(Get-Alias pcKeysAlias).Definition')).toBe('Get-Location')
      } finally {
        await s.request('run', { kind: 'silent', script: "$global:__pcKeysPath = ''; . $__pcLoadKeys" })
      }
    }, 30000)

    it('refuses a file whose top level would exit or break out of the loader', async () => {
      await withPlugins(
        {
          ExitGuard: ['function Get-PcExitGuard { 1 }', 'if ($true) { exit }'],
          BreakOut: ['function Get-PcBreakOut { 1 }', 'break'],
          Fine: ['function Get-PcFine { 1 }', 'foreach ($i in 1, 2) { if ($i -eq 1) { continue }; break }', 'function Get-PcLoop { foreach ($x in 1) { break } }'],
        },
        async ({ def, plugins }) => {
          const errors = def.errors.join('\n')
          expect(errors).toMatch(/plugin ExitGuard \(entry\.ps1\): .*exit.*\(line 2\)/)
          expect(errors).toMatch(/plugin BreakOut \(entry\.ps1\): .*break.*\(line 2\)/)
          expect(errors).not.toMatch(/plugin Fine/)
          expect(await evaluate('[bool](Get-Command Get-PcExitGuard -ErrorAction Ignore)')).toBe('False')
          expect(await evaluate('[bool](Get-Command Get-PcBreakOut -ErrorAction Ignore)')).toBe('False')
          expect(await evaluate('Get-PcFine')).toBe('1')
          // The loader went on: plugins after them loaded, and the keys were published (this event).
          expect(plugins.map((p) => p.name)).toEqual(expect.arrayContaining(['Sample', 'Rooted']))
          expect(await evaluate('Get-PcRooted')).toBe(join(shippedDir, 'Rooted'))
        },
      )
    }, 30000)
  })

  // Register-PcDrive: a drive whose folders come from the plugin's scriptblocks (#19).
  describe('plugin drives', () => {
    /** A drive over an in-memory tree: '' is the root, 'sub' a folder; a trailing '/' marks a container. */
    const demoEntry = [
      "$script:DemoTree = @{ '' = @('sub/', 'top.txt', 'odd [1]''s.txt'); 'sub' = @('leaf.txt', 'deeper/'); 'sub\\deeper' = @() }",
      '$script:DemoLog = [System.Collections.Generic.List[string]]::new()',
      'function Get-DemoChild([string]$Path) {',
      '  foreach ($n in $script:DemoTree[$Path]) {',
      "    $c = $n.EndsWith('/')",
      "    [pscustomobject]@{ PSTypeName = 'Demo.Item'; Name = $n.TrimEnd('/'); IsContainer = $c; Length = $(if ($c) { $null } else { 42 }); LastWriteTime = [datetime]::new(2026, 1, 2, 3, 4, 5, [DateTimeKind]::Utc) }",
      '  }',
      '}',
      "Register-PcDrive Demo -Description 'Demo drive' -Icon star -Refresh 2s -List { param($Path) Get-DemoChild $Path } -Remove { param($Path) $script:DemoLog.Add(\"remove $Path\") } -Rename { param($Path, $NewName) $script:DemoLog.Add(\"rename $Path $NewName\") }",
      // A second drive: creates and copies, and its -List throws below 'bad'.
      "Register-PcDrive Spare -List { param($Path) if ($Path -eq 'bad') { throw 'cannot list bad' }; [pscustomobject]@{ Name = 'a' }; [pscustomobject]@{ Name = 'bad'; IsContainer = $true } } -NewItem { param($Path, $ItemType, $Value) $script:DemoLog.Add(\"new $Path $ItemType\") } -Copy { param($Path, $Destination) $script:DemoLog.Add(\"copy $Path $Destination\") } -Read { param($Path) if ($Path -eq 'bad') { throw 'cannot read bad' }; @{ Text = '{\"a\":1}'; Language = 'JSON' } }",
    ]
    const log = async (): Promise<string> => {
      const text = await evaluate("$script:DemoLog -join '|'; $script:DemoLog.Clear()")
      return text
    }
    let demoDir = ''

    /** Format data the plugin ships for its items: a table with a computed column. */
    const demoFormat = `<?xml version="1.0" encoding="utf-8"?>
<Configuration><ViewDefinitions><View>
  <Name>Demo.Item</Name>
  <ViewSelectedBy><TypeName>Demo.Item</TypeName></ViewSelectedBy>
  <TableControl>
    <TableHeaders><TableColumnHeader><Label>Name</Label><Width>20</Width></TableColumnHeader><TableColumnHeader><Label>Kind</Label><Width>8</Width></TableColumnHeader></TableHeaders>
    <TableRowEntries><TableRowEntry><TableColumnItems>
      <TableColumnItem><PropertyName>Name</PropertyName></TableColumnItem>
      <TableColumnItem><ScriptBlock>if ($_.IsContainer) { 'folder' } else { 'file' }</ScriptBlock></TableColumnItem>
    </TableColumnItems></TableRowEntry></TableRowEntries>
  </TableControl>
</View></ViewDefinitions></Configuration>
`

    beforeAll(async () => {
      demoDir = makePlugin(userDir, 'DemoDrive', {}, [...demoEntry, "Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Demo.format.ps1xml')"])
      writeFileSync(join(demoDir, 'Demo.format.ps1xml'), demoFormat)
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('DemoDrive'))).toEqual([])
      // The listing pool is replaced in the background after a reload: wait until it has the drive.
      for (let i = 0; i < 50; i++) {
        if (await s.request('list', { path: 'Demo:\\' }).then(() => true, () => false)) break
        await new Promise((r) => setTimeout(r, 200))
      }
    }, 30000)

    afterAll(async () => {
      await s.request('run', { kind: 'silent', script: "Set-Location -LiteralPath $HOME" })
      rmSync(demoDir, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('lists, navigates and gets items in the terminal', async () => {
      expect(await evaluate("(Get-ChildItem Demo:\\ | ForEach-Object Name) -join ','")).toBe("sub,top.txt,odd [1]'s.txt")
      expect(await evaluate("Set-Location Demo:\\sub; (Get-ChildItem | ForEach-Object Name) -join ','; (Get-Location).Path")).toBe('leaf.txt,deeper\r\nDemo:\\sub')
      expect(await evaluate("(Get-Item -LiteralPath Demo:\\sub\\leaf.txt).Length; (Get-Item Demo:\\sub).PSIsContainer; Test-Path Demo:\\nope")).toBe('42\r\nTrue\r\nFalse')
      await s.request('run', { kind: 'silent', script: 'Set-Location -LiteralPath $HOME' })
    })

    it("shows the plugin's format data in the format view", async () => {
      const l = (await s.request('list', { path: 'Demo:\\', format: true })) as Listing
      expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind'])
      expect(l.items.map((i) => [i.n, i.f?.[1]])).toEqual([
        ['sub', 'folder'],
        ['top.txt', 'file'],
        ["odd [1]'s.txt", 'file'],
      ])
    })

    it('selects drive items with Select-PcItem and lists them with Show-PcList', async () => {
      s.setSelection(
        { dir: 'Demo:\\', provider: 'PcScript', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
      let sel = waitFor(s, 'select')
      await s.request('run', { kind: 'typed', script: "Get-ChildItem Demo:\\ | Where-Object Name -like '*.txt' | Select-PcItem" })
      expect(await sel).toMatchObject({ side: 'active', dir: null, names: ['top.txt', "odd [1]'s.txt"] })
      // Items of another folder of the drive: the panel goes there first.
      sel = waitFor(s, 'select')
      await s.request('run', { kind: 'typed', script: 'Get-ChildItem Demo:\\sub | Select-PcItem' })
      expect(await sel).toMatchObject({ dir: 'Demo:\\sub', names: ['leaf.txt', 'deeper'] })

      const shown = waitFor(s, 'list')
      await s.request('run', { kind: 'typed', script: 'Get-ChildItem Demo:\\sub | Show-PcList -Title Demo' })
      const l = await shown
      expect(l.provider).toBe('PcScript')
      expect(l.items.map((i) => [i.n, i.p])).toEqual([
        ['leaf.txt', 'Demo:\\sub\\leaf.txt'],
        ['deeper', 'Demo:\\sub\\deeper'],
      ])
      expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind'])
    }, 30000)

    it('refuses to remove or rename the drive root, and stops recursing a tree without end', async () => {
      await log()
      const err = (cmd: string): Promise<string> => evaluate(`try { ${cmd} -ErrorAction Stop | Out-Null; 'no error' } catch { $_.Exception.Message }`)
      expect(await err('Remove-Item -LiteralPath Demo:\\ -Recurse -Force')).toMatch(/root/i)
      expect(await err('Rename-Item -LiteralPath Demo:\\ -NewName x')).toMatch(/root/i)
      expect(await log()).toBe('')
      // A -List that ignores $Path: every folder holds itself.
      await s.request('run', { kind: 'silent', script: "Register-PcDrive Loop -List { [pscustomobject]@{ Name = 'again'; IsContainer = $true } }" })
      const out = await evaluate("$n = @(Get-ChildItem Loop:\\ -Recurse -ErrorAction SilentlyContinue -ErrorVariable e).Count; \"$n $($e.Count -gt 0)\"; Remove-PSDrive Loop")
      const [n, warned] = out.split(' ')
      expect(Number(n)).toBeGreaterThan(10)
      // At most 64 levels below the folder, like -Depth 64: 65 levels listed.
      expect(Number(n)).toBeLessThanOrEqual(65)
      expect(warned).toBe('True')
      expect(await evaluate("@(Get-ChildItem Demo:\\ -Recurse -Depth 0).Count")).toBe('3')
    }, 30000)

    it("is not offered where the session has another provider's drive of that name", async () => {
      // The user's session (a profile, startup.ps1) has a drive Clash: the listing pool, without a profile, must
      // not show the plugin's Clash: in its place, or the panel and the typed commands would disagree.
      const clashDir = join(root, 'clash')
      mkdirSync(clashDir, { recursive: true })
      writeFileSync(join(clashDir, 'real.txt'), 'x')
      await s.request('run', { kind: 'silent', script: `New-PSDrive Clash FileSystem ${q(clashDir)} -Scope Global | Out-Null` })
      const plugin = makePlugin(userDir, 'ClashDrive', {}, ["Register-PcDrive Clash -List { [pscustomobject]@{ Name = 'fake.txt' } }"])
      try {
        const { def } = await reload()
        expect(def.errors.some((e) => e.includes('ClashDrive') && /exists already/.test(e))).toBe(true)
        // Give the pool time to be replaced, then compare.
        await new Promise((r) => setTimeout(r, 1500))
        for (let i = 0; i < 5; i++) {
          const drives = (await s.request('drives', {})) as DriveInfo[]
          expect(drives.find((d) => d.name === 'Clash')?.provider ?? 'FileSystem').not.toBe('PcScript')
          const l = await s.request('list', { path: 'Clash:\\' }).then((x) => x as Listing, () => null)
          expect(l?.pcDrive ?? null).toBeNull()
          expect(l?.items.map((x) => x.n) ?? []).not.toContain('fake.txt')
          await new Promise((r) => setTimeout(r, 300))
        }
      } finally {
        rmSync(plugin, { recursive: true, force: true })
        await s.request('run', { kind: 'silent', script: 'Remove-PSDrive Clash -Scope Global' })
        await reload()
      }
    }, 40000)

    it('is in the drive menu with its description and icon', async () => {
      const drives = (await s.request('drives', {})) as DriveInfo[]
      const demo = drives.find((d) => d.name === 'Demo')
      expect(demo).toMatchObject({ provider: 'PcScript', path: 'Demo:\\', description: 'Demo drive', icon: 'star' })
    })

    it('lists in the panel with sizes, dates, parent and the drive operations', async () => {
      // The pool may still be opening with the plugin (after the reload in beforeAll).
      let root: Listing | null = null
      for (let i = 0; i < 50 && !root; i++) {
        root = (await s.request('list', { path: 'Demo:\\' }).catch(() => null)) as Listing | null
        if (!root) await new Promise((r) => setTimeout(r, 200))
      }
      expect(root).toMatchObject({ path: 'Demo:\\', provider: 'PcScript', parent: null })
      expect(root!.items.map((e) => [e.n, e.d, e.s])).toEqual([
        ['sub', true, -1],
        ['top.txt', false, 42],
        ["odd [1]'s.txt", false, 42],
      ])
      expect(root!.items[1].m).toBe(Date.UTC(2026, 0, 2, 3, 4, 5))
      expect(root!.pcDrive).toEqual({ name: 'Demo', ops: ['remove', 'rename'], refresh: 2000 })
      const sub = (await s.request('list', { path: 'Demo:\\sub' })) as Listing
      expect(sub).toMatchObject({ path: 'Demo:\\sub', parent: 'Demo:\\' })
      expect(sub.items.map((e) => e.n)).toEqual(['leaf.txt', 'deeper'])
    }, 30000)

    it('maps Remove-Item, Rename-Item, New-Item and copies to the scriptblocks', async () => {
      await log()
      await s.request('run', { kind: 'silent', script: "Remove-Item -LiteralPath \"Demo:\\odd [1]'s.txt\", Demo:\\sub -Recurse -Force" })
      await s.request('run', { kind: 'silent', script: 'Rename-Item -LiteralPath Demo:\\top.txt -NewName new.txt' })
      await s.request('run', { kind: 'silent', script: 'New-Item -ItemType Directory -Path Spare:\\made | Out-Null' })
      await s.request('run', { kind: 'silent', script: 'Copy-PcDriveItem -LiteralPath Spare:\\a -Destination C:\\tmp' })
      await s.request('run', { kind: 'silent', script: 'Copy-Item -LiteralPath Spare:\\a -Destination Spare:\\b' })
      expect((await log()).split('|')).toEqual([
        "remove odd [1]'s.txt",
        'remove sub',
        'rename top.txt new.txt',
        'new made Directory',
        'copy a C:\\tmp',
        'copy a Spare:\\b',
      ])
    })

    it('says which operation a drive lacks, and reports a failing -List', async () => {
      const err = (cmd: string): Promise<string> => evaluate(`try { ${cmd} -ErrorAction Stop | Out-Null; 'no error' } catch { $_.Exception.Message }`)
      expect(await err('New-Item -ItemType Directory -Path Demo:\\x')).toBe('Demo: cannot create items (the plugin gave no -NewItem).')
      expect(await err('Copy-PcDriveItem -LiteralPath Demo:\\top.txt -Destination C:\\tmp')).toBe('Demo: cannot copy items (the plugin gave no -Copy).')
      expect(await err('Remove-Item -LiteralPath Spare:\\a -Force')).toBe('Spare: cannot remove items (the plugin gave no -Remove).')
      expect(await err('Rename-Item -LiteralPath Spare:\\a -NewName z')).toBe('Spare: cannot rename items (the plugin gave no -Rename).')
      expect(await err('Copy-PcDriveItem -LiteralPath $HOME -Destination C:\\tmp')).toMatch(/not on a plugin drive/)
      expect(await err('Get-ChildItem Spare:\\bad')).toBe('cannot list bad')
      await expect(s.request('list', { path: 'Spare:\\bad' })).rejects.toThrow(/cannot list bad/)
    })

    it('views an item through -Read (API 1.3), with its language', async () => {
      expect(await s.request('read', { path: 'Spare:\\a', max: 1000 })).toEqual({
        path: 'Spare:\\a', size: 7, truncated: false, binary: false, text: '{"a":1}', language: 'json',
      })
      expect(await s.request('read', { path: 'Spare:\\a', max: 3 })).toMatchObject({ size: 7, truncated: true, text: '{"a' })
      // Without -Read, the item's properties (Format-List).
      expect(((await s.request('read', { path: 'Demo:\\top.txt', max: 1000 })) as FileHead).text).toMatch(/Name\s*: top\.txt/)
      await expect(s.request('read', { path: 'Spare:\\bad', max: 1000 })).rejects.toThrow(/cannot read bad/)
      expect(((await s.request('list', { path: 'Spare:\\' })) as Listing).pcDrive?.ops).toEqual(['newItem', 'copy', 'read'])
    })

    it('keeps the terminal inside the drive across a reload, and drops the drive when the plugin is disabled', async () => {
      await s.request('run', { kind: 'silent', script: 'Set-Location Demo:\\sub' })
      await reload()
      expect(await evaluate('(Get-Location).Path; (Get-ChildItem | ForEach-Object Name) -join ","')).toBe('Demo:\\sub\r\nleaf.txt,deeper')
      await s.request('run', { kind: 'silent', script: 'Set-Location -LiteralPath $HOME' })
      await reload(['DemoDrive'])
      expect(await evaluate('[bool](Get-PSDrive Demo -ErrorAction Ignore)')).toBe('False')
      await reload()
      expect(await evaluate('[bool](Get-PSDrive Demo -ErrorAction Ignore)')).toBe('True')
    }, 30000)
  })

  // docs/plugins.md walks through this plugin: it must load cleanly and do what the text says.
  describe('scoped keys', () => {
    it('sends -Provider and -Path as a scope; replaces and removes only within the same scope', async () => {
      const dir = makePlugin(userDir, 'Scoped', {}, [
        "Set-PcKey F4 view -Provider Registry -Title Look",
        "Set-PcKey F4 view -Provider registry -Title Look2",
        "Set-PcKey F4 edit -Path 'C:\\x\\*'",
        "Remove-PcKey F4 -Path 'C:\\x\\*'",
        'Add-PcCommand scoped-cmd { 1 }',
        'Add-PcCommand scoped-cmd { 2 } -Provider PcScript -Path Demo:\\',
        "Add-PcMenuItem 'Open' view -Provider Registry",
        "Add-PcMenuItem 'Scoped only' view -Path 'Demo:\\'",
        "Remove-PcMenuItem 'Scoped only' -Path 'demo:\\'",
      ])
      try {
        const { def } = await reload()
        expect(def.errors.filter((e) => e.includes('Scoped'))).toEqual([])
        const f4 = def.keys.filter((k) => k.chord === 'F4' && k.scope)
        // Keys are sent in order, scoped like unscoped: the app lets a later key of the same chord and scope win.
        expect(f4).toEqual([
          expect.objectContaining({ action: 'view', title: 'Look', scope: { provider: ['Registry'], path: [] } }),
          expect.objectContaining({ action: 'view', title: 'Look2', scope: { provider: ['registry'], path: [] } }),
          expect.objectContaining({ action: 'edit', scope: { provider: [], path: ['C:\\x\\*'] } }),
          expect.objectContaining({ remove: true, scope: { provider: [], path: ['C:\\x\\*'] } }),
        ])
        const cmds = def.commands.filter((c) => c.name === 'scoped-cmd')
        expect(cmds.map((c) => [c.script, c.scope ?? null])).toEqual([
          ['1', null],
          ['2', { provider: ['PcScript'], path: ['Demo:\\'] }],
        ])
        const open = def.menu.filter((m) => m.title === 'Open')
        expect(open.map((m) => m.scope ?? null)).toEqual([null, { provider: ['Registry'], path: [] }])
        expect(def.menu.some((m) => m.title === 'Scoped only')).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 30000)

    it('refuses an empty -Provider or -Path instead of applying the entry everywhere', async () => {
      const dir = makePlugin(userDir, 'EmptyScope', {}, [
        'Set-PcKey F9 view -Path $env:PWSHCMD_NO_SUCH_VARIABLE',
        "Add-PcMenuItem 'Empty scope' view -Provider ''",
        "Add-PcCommand empty-scope { 1 } -Path ''",
        "Remove-PcKey F3 -Path ''",
      ])
      try {
        const { def } = await reload()
        const errors = def.errors.filter((e) => e.includes('EmptyScope'))
        expect(errors).toHaveLength(4)
        expect(errors.filter((e) => /-Path is empty/.test(e))).toHaveLength(3)
        expect(errors.filter((e) => /-Provider is empty/.test(e))).toHaveLength(1)
        expect(def.keys.some((k) => k.chord === 'F9')).toBe(false)
        expect(def.keys.some((k) => k.chord === 'F3' && k.remove)).toBe(false)
        expect(def.menu.some((m) => m.title === 'Empty scope')).toBe(false)
        expect(def.commands.some((c) => c.name === 'empty-scope')).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
        await reload()
      }
    }, 30000)
  })

  describe('decorations', () => {
    let plugin: string
    let repo: string
    let plain: string

    /** Lists a folder and waits for the decorate event that answers it. */
    const decorated = async (path: string): Promise<{ l: Listing; e: DecorateEvent }> => {
      const events: DecorateEvent[] = []
      const on = (e: BridgeEvent): void => void (e.t === 'decorate' && events.push(e))
      s.on('event', on)
      try {
        const l = await s.request('list', { path })
        expect(l.decorate).toBeTruthy()
        const deadline = Date.now() + 15000
        let e: DecorateEvent | undefined
        while (!(e = events.find((x) => x.ids.includes(l.decorate!))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
        expect(e).toBeTruthy()
        return { l, e: e! }
      } finally {
        s.off('event', on)
      }
    }

    beforeAll(async () => {
      repo = join(root, 'deco-repo')
      plain = join(root, 'deco-plain')
      mkdirSync(repo, { recursive: true })
      mkdirSync(plain, { recursive: true })
      writeFileSync(join(repo, '.decor'), '')
      writeFileSync(join(repo, 'a.txt'), 'x')
      writeFileSync(join(repo, 'bb.txt'), 'x')
      writeFileSync(join(plain, 'a.txt'), 'x')
      const scope = `-Provider FileSystem -Path ${q(join(root, 'deco-*'))}`
      plugin = makePlugin(userDir, 'Decor', { ApiVersion: '1.7' }, [
        `Register-PcFolderInfo DecoRepo ${scope} -Tag deco -Test { param($F) Test-Path -LiteralPath (Join-Path $F '.decor') } -Folder { param($F) @{ Status = 'st-ok'; Title = 'the title'; Tags = 'extra' } }`,
        `Register-PcFolderInfo BadTest ${scope} -Test { throw 'testfail' }`,
        `Register-PcColumn DState ${scope} -Tag deco -Width 3 -Folder { param($F, $Names) $h = @{}; foreach ($n in $Names) { $h[$n] = "S$($n.Length)" }; $h }`,
        `Register-PcColor DFolder ${scope} -Tag deco -Folder { param($F, $Names) @{ 'a.txt' = 'yellow'; 'bb.txt' = @{ Color = '#112233'; Bold = $true } } }`,
        `Register-PcColor DItem ${scope} -Tag deco -Item { param($I) if ($I.Name -eq 'a.txt') { $PSStyle.Italic } }`,
        `Register-PcColor DLater ${scope} -Tag deco -Folder { param($F, $Names) @{ 'a.txt' = 'brightRed' } }`,
        "Set-PcKey Ctrl+Shift+F11 { 'deco' } -Tag deco",
        "Add-PcMenuItem 'Deco only' { 'x' } -Tag deco, extra",
      ])
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('Decor'))).toEqual([])
      expect(def.keys.find((k) => k.chord === 'Ctrl+Shift+F11')?.scope).toEqual({ provider: [], path: [], tag: ['deco'] })
      expect(def.menu.find((m) => m.title === 'Deco only')?.scope?.tag).toEqual(['deco', 'extra'])
    }, 30000)

    afterAll(async () => {
      rmSync(plugin, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('tags a folder by its test and decorates it after the listing', async () => {
      const { l, e } = await decorated(repo)
      expect(l.tags).toEqual(['deco'])
      expect(l.decorErrors).toEqual({ BadTest: expect.stringMatching(/testfail/) })
      expect(l.columns).toEqual([{ name: 'DState', width: 3, align: 'left', deferred: true }])
      expect(l.items.find((i) => i.n === 'a.txt')?.c).toEqual([''])
      expect(e.path).toBe(repo)
      const at = (n: string): number => l.items.findIndex((i) => i.n === n)
      expect(new Map(e.columns.DState)).toEqual(new Map([[at('a.txt'), 'S5'], [at('bb.txt'), 'S6'], [at('.decor'), 'S6']]))
      const style = (n: string) => e.palette[e.styles.find(([i]) => i === at(n))![1]]
      // Merged per property in registration order: DFolder's colour, DItem's italic, then DLater's colour wins.
      expect(style('a.txt')).toEqual({ c: 'ansi:9', i: true })
      expect(style('bb.txt')).toEqual({ c: '#112233', b: true })
      expect(e.status).toBe('st-ok')
      expect(e.title).toBe('the title')
      expect(e.tags).toEqual(expect.arrayContaining(['deco', 'extra']))
      expect(e.errors).toEqual({})
    }, 30000)

    it('leaves a folder whose test fails alone', async () => {
      const l = await s.request('list', { path: plain })
      expect(l.tags ?? null).toBeNull()
      expect(l.columns ?? null).toBeNull()
      // No info's -Folder runs where its test failed, and the tagged rules do not apply.
      expect(l.decorate ?? null).toBeNull()
    }, 30000)

    it('reports the rules in Test-PcPlugin', async () => {
      expect(await evaluate(`((Test-PcPlugin ${q(plugin)} 3>$null).Decorations | Sort-Object) -join ','`)).toBe('BadTest,DecoRepo,DFolder,DItem,DLater')
    }, 30000)
  })

  describe('columns', () => {
    let colPlugin: string
    let cols: string
    let slow: string

    beforeAll(async () => {
      cols = join(root, 'cols')
      slow = join(root, 'slow')
      mkdirSync(cols, { recursive: true })
      mkdirSync(slow, { recursive: true })
      writeFileSync(join(cols, 'ab.txt'), 'x')
      writeFileSync(join(cols, 'c.txt'), 'x')
      for (let i = 0; i < 80; i++) writeFileSync(join(slow, `f${i}.txt`), 'x')
      mkdirSync(join(root, 'block'), { recursive: true })
      writeFileSync(join(root, 'block', 'b.txt'), 'x')
      mkdirSync(join(root, 'tabcol'), { recursive: true })
      writeFileSync(join(root, 'tabcol', 't.txt'), 'x')
      colPlugin = makePlugin(userDir, 'Col', {}, [
        'function Get-PcColLen($Item) { "$($Item.Name.Length * 2)" }',
        `Register-PcColumn -Name Len2 -Provider FileSystem -Path ${q(join(root, 'cols*'))} -Width 6 -Align Right -Value { param($Item) Get-PcColLen $Item }`,
        `Register-PcColumn -Name Bad -Provider FileSystem -Path ${q(join(root, 'cols*'))} -Value { param($Item) throw 'colfail' }`,
        `Register-PcColumn -Name Slow -Provider FileSystem -Path ${q(join(root, 'slow*'))} -Value { param($Item) Start-Sleep -Milliseconds 50; 'z' }`,
        // A .NET call that PowerShell cannot stop (a slow share, DNS).
        `Register-PcColumn -Name Block -Provider FileSystem -Path ${q(join(root, 'block*'))} -Value { param($Item) [Threading.Thread]::Sleep(8000); 'b' }`,
        `Register-PcColumn -Name Tab -Provider FileSystem -Path ${q(join(root, 'tabcol*'))} -Value { param($Item) New-PcSession 'Get-Date'; 't' }`,
      ])
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('Col'))).toEqual([])
    }, 30000)

    afterAll(async () => {
      rmSync(colPlugin, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('adds a column only in its scope', async () => {
      const l = await s.request('list', { path: cols })
      expect(l.columns).toEqual([
        { name: 'Len2', width: 6, align: 'right' },
        { name: 'Bad', width: 10, align: 'left', error: expect.stringMatching(/colfail/) },
      ])
      expect(l.items.find((i) => i.n === 'ab.txt')?.c).toEqual(['12', ''])
      expect(l.items.find((i) => i.n === 'c.txt')?.c).toEqual(['10', ''])
      // A sub-folder is in scope too (the folder or any folder above it).
      mkdirSync(join(cols, 'sub'), { recursive: true })
      writeFileSync(join(cols, 'sub', 'd.txt'), 'x')
      expect((await s.request('list', { path: join(cols, 'sub') })).items[0].c).toEqual(['10', ''])
      const out = await s.request('list', { path: root })
      expect(out.columns ?? null).toBeNull()
      expect(out.items.every((i) => i.c === undefined)).toBe(true)
    }, 30000)

    it('keeps columns within their budget', async () => {
      const started = Date.now()
      const l = await s.request('list', { path: slow })
      expect(Date.now() - started).toBeLessThan(6000)
      expect(l.columnsCut).toBe(true)
      const cells = l.items.map((i) => i.c?.[0])
      expect(cells).toContain('z')
      expect(cells).toContain('')
      expect(cells.every((c) => c === 'z' || c === '')).toBe(true)
    }, 30000)

    it('returns at the budget even when a value blocks, without tying up the pool', async () => {
      // The value blocks for 8 s and the column budget is 2 s: under 6 s means the listing did not wait for the
      // value, with room for a slow CI runner (four parallel listings took 4.4 s there).
      const limit = 6000
      const block = join(root, 'block')
      let started = Date.now()
      const l = await s.request('list', { path: block })
      expect(Date.now() - started).toBeLessThan(limit)
      expect(l.columnsCut).toBe(true)
      expect(l.items[0].c).toEqual([''])
      // Listing it again while the first value still blocks does not start another one.
      started = Date.now()
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: block })))
      expect(Date.now() - started).toBeLessThan(limit)
      // The pool still lists other folders at once.
      started = Date.now()
      await s.request('list', { path: cols })
      expect(Date.now() - started).toBeLessThan(limit)
    }, 30000)

    it('refuses New-PcSession in listing runspaces', async () => {
      let opened = false
      const on = (e: BridgeEvent): void => void (e.t === 'newSession' && (opened = true))
      s.on('event', on)
      try {
        const l = await s.request('list', { path: join(root, 'tabcol') })
        expect(l.columns?.[0].error).toMatch(/listing runspaces/)
        await new Promise((r) => setTimeout(r, 1000))
        expect(opened).toBe(false)
      } finally {
        s.off('event', on)
      }
    }, 30000)

    it('matches a drive root as -Path', async () => {
      const driveRoot = resolve(root).slice(0, 3) // C:\
      await s.request('run', { kind: 'silent', script: `Register-PcColumn -Name RootCol -Provider FileSystem -Path ${q(driveRoot)} -Value { 'r' }` })
      try {
        const l = await s.request('list', { path: root })
        expect(l.columns?.map((c) => c.name)).toContain('RootCol')
      } finally {
        await reload()
      }
    }, 30000)

    it('is not registered by listing runspaces', async () => {
      // Every pool runspace loads the plugin too; only the main session's registrations count, so a reload
      // that drops the plugin drops its columns, however many runspaces opened meanwhile.
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: cols })))
      rmSync(colPlugin, { recursive: true, force: true })
      await reload()
      await Promise.all([1, 2, 3, 4].map(() => s.request('list', { path: slow })))
      expect((await s.request('list', { path: cols })).columns ?? null).toBeNull()
      colPlugin = makePlugin(userDir, 'Col', {}, [])
    }, 60000)
  })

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

  // #26: Rename-PcItems, Get-PcRenamePlan, Undo-PcRename and the shipped MultiRename plugin.
  describe('multi-rename', () => {
    let k = 0
    let undoDir = ''
    /** A fresh folder with these files (content = name), and folders for names ending with \. */
    const folder = (names: string[]): string => {
      const d = join(root, `mr-${++k}`)
      mkdirSync(d, { recursive: true })
      for (const n of names) {
        if (n.endsWith('\\')) mkdirSync(join(d, n), { recursive: true })
        else {
          mkdirSync(dirname(join(d, n)), { recursive: true })
          writeFileSync(join(d, n), n)
        }
      }
      return d
    }
    const list = (d: string): string => readdirSync(d).sort().join(',')
    const paths = (d: string, names: string[]): string => names.map((n) => q(join(d, n))).join(', ')
    /** Get-PcRenamePlan's new names (or messages) in order. */
    const plan = async (d: string, names: string[], args: string, what = 'NewName'): Promise<string[]> =>
      (await evaluate(`@(Get-PcRenamePlan -LiteralPath ${paths(d, names)} ${args}).${what} -join '|'`)).split('|')

    beforeAll(async () => {
      undoDir = join(root, 'mr-undo')
      await evaluate(`$env:PWSHCMD_RENAME_UNDO_DIR = ${q(undoDir)}`)
    })

    afterAll(async () => {
      await evaluate('Remove-Item Env:\\PWSHCMD_RENAME_UNDO_DIR -ErrorAction Ignore')
    })

    it('makes names from masks: ranges, counter, dates, case switches, brackets', async () => {
      const d = folder(['abcdefghij.txt', 'b.md', 'noext'])
      const all = ['abcdefghij.txt', 'b.md', 'noext']
      expect(await plan(d, ['abcdefghij.txt'], `-NameMask '[N3]-[N2-5]-[N2,3]-[N8-]-[N-3-]-[N-5,2]-[N20-]-[P]' -ExtMask '[E1-2]'`)).toEqual([
        `c-bcde-bcd-hij-hij-fg--${basename(d)}.tx`,
      ])
      expect(await plan(d, all, `-NameMask 'img_[C]' -CounterStart 9 -CounterStep 2 -CounterDigits 3`)).toEqual(['img_009.txt', 'img_011.md', 'img_013'])
      expect(await plan(d, all, `-NameMask '[C5+10:2]_[N]'`)).toEqual(['05_abcdefghij.txt', '15_b.md', '25_noext'])
      const t = statSync(join(d, 'b.md')).mtime
      const two = (v: number): string => String(v).padStart(2, '0')
      const ymd = `${t.getFullYear()}${two(t.getMonth() + 1)}${two(t.getDate())}`
      expect(await plan(d, ['b.md'], `-NameMask '[YMD]-[hms]'`)).toEqual([`${ymd}-${two(t.getHours())}${two(t.getMinutes())}${two(t.getSeconds())}.md`])
      expect(await plan(d, ['b.md'], `-NameMask '[F]hello wORLD[n] Ab[U]cd[L]EF[[]x[]]' -ExtMask '[U][E]'`)).toEqual(['Hello World AbCDef[x].MD'])
      // An empty extension mask drops the extension.
      expect(await plan(d, ['b.md'], `-ExtMask ''`)).toEqual(['b'])
      // Broken masks name the mask and the position.
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -NameMask 'a[X]' } catch { $_.Exception.Message }`)).toBe('Name mask: [X] at position 2 is unknown.')
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -ExtMask '[E' } catch { $_.Exception.Message }`)).toMatch(/^Extension mask: the '\[' at position 1 is not closed/)
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['b.md'])} -NameMask '[N0-2]' } catch { $_.Exception.Message }`)).toMatch(/counts characters from 1/)
    }, 30000)

    it('searches and replaces, then changes the case', async () => {
      const d = folder(['abcdefghij.txt', 'My File-name.TXT'])
      expect(await plan(d, ['abcdefghij.txt'], `-Search 'ABC|ij' -Replace '_'`)).toEqual(['_defgh_.txt'])
      expect(await plan(d, ['abcdefghij.txt'], `-Search '^(..)(.*)\\.txt$' -Replace '$2$1.md' -Regex`)).toEqual(['cdefghijab.md'])
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${paths(d, ['abcdefghij.txt'])} -Search '(' -Regex } catch { $_.Exception.Message }`)).toMatch(/not a valid regular expression/)
      expect(await plan(d, ['My File-name.TXT'], '-Case Title')).toEqual(['My File-Name.txt'])
      expect(await plan(d, ['My File-name.TXT'], '-Case First')).toEqual(['My file-name.txt'])
      expect(await plan(d, ['My File-name.TXT'], '-Case Lower -Search file -Replace doc')).toEqual(['my doc-name.txt'])
    }, 30000)

    it('checks names: invalid, two on one name, a name that exists and stays; all or nothing', async () => {
      const d = folder(['a.txt', 'b.txt', 'c.txt'])
      expect(await plan(d, ['a.txt'], `-NameMask 'con' -ExtMask ''`, 'Message')).toEqual(['con is a name Windows reserves for a device'])
      expect(await plan(d, ['a.txt'], `-NameMask 'x?y'`, 'Message')).toEqual(['the new name has the character ?, which Windows does not allow'])
      expect(await plan(d, ['a.txt'], `-NameMask 'x ' -ExtMask ''`, 'Status')).toEqual(['Invalid'])
      expect(await plan(d, ['a.txt', 'nope.txt'], '', 'Status')).toEqual(['Unchanged', 'Invalid'])
      expect(await plan(d, ['a.txt', 'b.txt'], `-NameMask 'x'`, 'Status')).toEqual(['Conflict', 'Conflict'])
      expect(await plan(d, ['a.txt'], `-NameMask 'c'`, 'Message')).toEqual(['c.txt already exists'])
      // The same name selected twice counts once.
      expect(await plan(d, ['a.txt', 'a.txt'], `-NameMask 'z'`)).toEqual(['z.txt'])
      // One problem: nothing is renamed.
      expect(await evaluate(`try { Rename-PcItems -LiteralPath ${paths(d, ['a.txt', 'b.txt'])} -NameMask '[N]1' -Search 'b1' -Replace 'c' } catch { $_.FullyQualifiedErrorId.Split(',')[0] }`)).toBe('PcRenameConflict')
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
      // Inside a zip archive and other providers: refused.
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath 'HKCU:\\Software' } catch { $_.Exception.Message }`)).toMatch(/Registry provider use Rename-Item/)
      await evaluate(`Compress-Archive -LiteralPath ${q(join(d, 'a.txt'))} -DestinationPath ${q(join(d, 'z.zip'))}`)
      expect(await evaluate(`try { Get-PcRenamePlan -LiteralPath ${q(join(d, 'z.zip', 'a.txt'))} } catch { $_.Exception.Message }`)).toMatch(/inside zip archives/)
    }, 30000)

    it('renames cycles, case-only names, a folder with an item inside; undoes runs one by one', async () => {
      const d = folder(['1.txt', '2.txt', '3.txt', 'Folder\\inner.TXT'])
      const content = (): string => ['1.txt', '2.txt', '3.txt'].map((n) => readFileSync(join(d, n), 'utf8')).join(',')
      // 3 → 1, 1 → 2, 2 → 3 in one run: a cycle through temporary names.
      expect(await evaluate(`(Rename-PcItems -LiteralPath ${paths(d, ['3.txt', '1.txt', '2.txt'])} -NameMask '[C]' -PassThru).Name -join ','`)).toBe('1.txt,2.txt,3.txt')
      expect(content()).toBe('3.txt,1.txt,2.txt')
      // A case-only rename of a folder and of the file inside it, in one run.
      expect(await evaluate(`(Rename-PcItems -LiteralPath ${paths(d, ['Folder\\inner.TXT', 'Folder'])} -Case Upper -PassThru).FullName -join ','`)).toBe(
        `${join(d, 'FOLDER', 'INNER.TXT')},${join(d, 'FOLDER')}`,
      )
      expect(readdirSync(d).sort()).toEqual(['1.txt', '2.txt', '3.txt', 'FOLDER'])
      expect(readdirSync(join(d, 'FOLDER'))).toEqual(['INNER.TXT'])
      expect(await evaluate(`(Undo-PcRename -List | ForEach-Object Count) -join ','`)).toBe('2,3')
      await evaluate('Undo-PcRename')
      expect(readdirSync(d).sort()).toEqual(['1.txt', '2.txt', '3.txt', 'Folder'])
      expect(readdirSync(join(d, 'Folder'))).toEqual(['inner.TXT'])
      await evaluate('Undo-PcRename')
      expect(content()).toBe('1.txt,2.txt,3.txt')
      expect(await evaluate('Undo-PcRename 3>&1')).toMatch(/Nothing to undo/)
      // -WhatIf changes nothing and records nothing.
      await evaluate(`Rename-PcItems -LiteralPath ${paths(d, ['1.txt'])} -NameMask z -WhatIf`)
      expect(list(d)).toBe('1.txt,2.txt,3.txt,Folder')
      expect(await evaluate('@(Undo-PcRename -List).Count')).toBe('0')
    }, 30000)

    it('puts back what it renamed when a file is in use, and refuses an undo whose names are taken', async () => {
      const d = folder(['a.txt', 'b.txt', 'c.txt'])
      const r = await evaluate(
        `$fs = [IO.File]::Open(${q(join(d, 'c.txt'))}, 'Open', 'Read', 'None'); try { Rename-PcItems -LiteralPath ${paths(d, ['a.txt', 'b.txt', 'c.txt'])} -NameMask 'r[N]' } catch { $_.FullyQualifiedErrorId.Split(',')[0]; $_.Exception.Message } finally { $fs.Dispose() }`,
      )
      expect(r).toMatch(/^PcRenameFailed\r?\nRenaming failed: .*The renames done before it were undone\.$/s)
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
      await evaluate(`Rename-PcItems -LiteralPath ${paths(d, ['a.txt'])} -NameMask x`)
      writeFileSync(join(d, 'a.txt'), 'new')
      expect(await evaluate(`try { Undo-PcRename } catch { $_.Exception.Message }`)).toMatch(/cannot be renamed back.*a\.txt already exists/)
      expect(list(d)).toBe('a.txt,b.txt,c.txt,x.txt')
      rmSync(join(d, 'a.txt'))
      await evaluate('Undo-PcRename')
      expect(list(d)).toBe('a.txt,b.txt,c.txt')
    }, 30000)

    it('MultiRename (shipped): Ctrl+M opens a dialog that previews and types Rename-PcItems', async () => {
      const copy = join(userDir, 'MultiRename')
      cpSync(resolve(__dirname, '../resources/plugins/MultiRename'), copy, { recursive: true })
      const d = folder(['d.txt', 'a.txt', 'c.txt', 'b.txt', 'it\u2019s.txt'])
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'MultiRename')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('MultiRename'))).toEqual([])
        expect(def.keys.find((x) => x.chord === 'Ctrl+M')).toMatchObject({ action: 'multirename', scope: { provider: ['FileSystem'] } })
        expect(def.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['multirename', 'multirename-undo']))
        const menu = def.menu.map((m) => m.title)
        expect(menu.indexOf('Multi-rename…')).toBe(menu.indexOf('Rename') + 1)
        const bar = (def.toolbar ?? []).map((t) => t.title)
        expect(bar.indexOf('Multi-rename…')).toBe(bar.indexOf('Unpack') + 1)
        expect(def.toolbar?.find((t) => t.title === 'Multi-rename…')).toMatchObject({ action: 'multirename', icon: 'rename' })

        // The panel's order is the counter's: d, a, c, b as selected there.
        const order = ['d.txt', 'a.txt', 'c.txt', 'b.txt']
        s.setSelection({ dir: d, provider: 'FileSystem', selected: order.map((n) => join(d, n)), cursor: join(d, 'd.txt') }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
        const show = async (): Promise<DialogEvent> => {
          const ev = waitFor(s, 'dialog')
          await s.request('run', { kind: 'silent', script: 'Show-PcMultiRename' })
          return ev
        }
        let dlg = await show()
        expect(dlg).toMatchObject({ title: 'Multi-rename (4 items)', ok: 'Rename', preview: true })
        expect(dlg.fields.map((f) => `${f.name}:${f.type}${f.inline ? ':inline' : ''}`)).toEqual([
          'NameMask:text',
          'ExtMask:text',
          'Search:text',
          'Replace:text:inline',
          'Regex:bool',
          'Case:choice:inline',
          'CounterStart:number',
          'CounterStep:number:inline',
          'CounterDigits:number:inline',
        ])
        expect(dlg.fields[0].insert?.map((x) => x.text)).toContain('[C]')
        const values = { NameMask: 'f_[C]', ExtMask: '[E]', Search: '', Replace: '', Regex: false, Case: 'Keep', CounterStart: 1, CounterStep: 1, CounterDigits: 2 }
        // The listing pool loads the plugin in the background: wait until the preview works.
        let preview: DialogPreview | null = null
        for (let i = 0; i < 100 && !preview; i++) {
          preview = await s.request('dialogPreview', { dialog: dlg.id, values }).catch(() => null)
          if (!preview) await new Promise((r) => setTimeout(r, 100))
        }
        expect(preview).toEqual({
          columns: ['Name', 'New name', 'Note'],
          rows: [
            ['d.txt', 'f_01.txt', ''],
            ['a.txt', 'f_02.txt', ''],
            ['c.txt', 'f_03.txt', ''],
            ['b.txt', 'f_04.txt', ''],
          ],
          more: false,
          states: ['changed', 'changed', 'changed', 'changed'],
        })
        // Problems show red with the reason, and OK refuses while they remain.
        const clash = { ...values, NameMask: 'same' }
        const bad = await s.request('dialogPreview', { dialog: dlg.id, values: clash })
        expect(bad.states).toEqual(['error', 'error', 'error', 'error'])
        expect(bad.rows[0][2]).toBe('a.txt gets the same name')
        await expect(s.request('dialogOk', { dialog: dlg.id, values: clash })).rejects.toThrow(/4 of 4 items cannot be renamed/)
        await expect(s.request('dialogOk', { dialog: dlg.id, values: { ...values, NameMask: '[N]' } })).rejects.toThrow(/Nothing to rename/)
        const unchanged = await s.request('dialogPreview', { dialog: dlg.id, values: { ...values, NameMask: '[N]', Search: 'a', Replace: 'A' } })
        expect(unchanged.states).toEqual(['muted', 'changed', 'muted', 'muted'])

        // OK types one line with only what differs from the defaults; more than three items as $selPaths.
        expect((await s.request('dialogOk', { dialog: dlg.id, values }))?.success).toBe(true)
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe("Rename-PcItems -LiteralPath $selPaths -NameMask 'f_[C]' -CounterDigits 2")
        expect(list(d)).toBe('f_01.txt,f_02.txt,f_03.txt,f_04.txt,it\u2019s.txt')
        expect(readFileSync(join(d, 'f_01.txt'), 'utf8')).toBe('d.txt')

        // Up to three items by name, quoted (a typographic quote is a quote to PowerShell).
        s.setSelection({ dir: d, provider: 'FileSystem', selected: [join(d, 'it\u2019s.txt')], cursor: null }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
        dlg = await show()
        expect(dlg.title).toBe('Multi-rename (1 item)')
        expect((await s.request('dialogOk', { dialog: dlg.id, values: { ...values, NameMask: '[N]_x', Search: 's', Replace: 'S', Case: 'Upper' } }))?.success).toBe(true)
        // No [C] in the masks: the counter's options are left out.
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe(
          `Rename-PcItems -LiteralPath '${join(d, 'it\u2019\u2019s.txt')}' -NameMask '[N]_x' -Search 's' -Replace 'S' -Case Upper`,
        )
        expect(list(d)).toBe(['IT\u2019S_X.TXT', 'f_01.txt', 'f_02.txt', 'f_03.txt', 'f_04.txt'].sort().join(','))

        // Undo last rename: the command types Undo-PcRename.
        await s.request('run', { kind: 'typed', script: 'Undo-PcRename' })
        expect(list(d)).toBe(['f_01.txt', 'f_02.txt', 'f_03.txt', 'f_04.txt', 'it\u2019s.txt'].sort().join(','))
      } finally {
        rmSync(copy, { recursive: true, force: true })
        await reload()
      }
    }, 90000)
  })

  describe('documented sample plugin', () => {
    const sample = resolve(__dirname, '../docs/plugin-sample/Checksums')

    it('every shipped and sample plugin passes Test-PcPlugin', async () => {
      const folders = [resolve(__dirname, '../resources/plugins'), resolve(__dirname, '../docs/plugin-sample')]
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
      cpSync(resolve(__dirname, '../resources/plugins/ShellExtensions'), copy, { recursive: true })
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
      cpSync(resolve(__dirname, '../docs/plugin-sample/Renamer'), copy, { recursive: true })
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
      cpSync(resolve(__dirname, '../docs/plugin-sample/GitStatus'), copy, { recursive: true })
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
      cpSync(resolve(__dirname, '../docs/plugin-sample/Duplicates'), copy, { recursive: true })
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
      cpSync(resolve(__dirname, '../docs/plugin-sample/Describers'), copy, { recursive: true })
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
            "describer broken.md: unknown key 'colour' (name, extension, provider, path, kind, maxBytes, priority, version, tools, vision) (line 2)",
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
      cpSync(resolve(__dirname, '../docs/plugin-sample/LogTail'), copy, { recursive: true })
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
      const copy = join(userDir, 'Checksums')
      cpSync(sample, copy, { recursive: true })
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Checksums')).toMatchObject({ status: 'ok', version: '1.0.0', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Checksums'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['checksums-show', 'checksums-copy', 'checksums-verify']))
        expect(def.keys).toEqual(expect.arrayContaining([expect.objectContaining({ chord: 'Ctrl+Shift+H', action: 'checksums-show' })]))
        expect(def.menu.map((m) => m.title)).toEqual(expect.arrayContaining(['Checksum (SHA256)', 'Verify checksums']))
        expect(def.toolbar?.map((t) => t.title)).toContain('Checksums')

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
      cpSync(resolve(__dirname, '../docs/plugin-sample/Bookmarks'), copy, { recursive: true })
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

    describe('DirSync (shipped)', () => {
      let copy = ''
      let base = ''
      let k = 0
      const old = new Date(Date.now() - 3 * 3600_000)

      /** Two folders: same.txt (equal), left.txt, right.txt, newer.txt (newer left), diff.txt (same time, other size), sub\deep\f.txt (left only). */
      const pair = (): { l: string; r: string } => {
        const d = join(base, `case-${++k}`)
        const l = join(d, 'L')
        const r = join(d, 'R')
        mkdirSync(join(l, 'sub', 'deep'), { recursive: true })
        mkdirSync(r, { recursive: true })
        const at = new Date(Date.now() - 3600_000)
        const put = (path: string, text: string, time = at): void => {
          writeFileSync(path, text)
          utimesSync(path, time, time)
        }
        put(join(l, 'same.txt'), 'same')
        put(join(r, 'same.txt'), 'same')
        put(join(l, 'left.txt'), 'l')
        put(join(r, 'right.txt'), 'r')
        put(join(l, 'newer.txt'), 'new')
        put(join(r, 'newer.txt'), 'old', old)
        put(join(l, 'diff.txt'), 'aaa')
        put(join(r, 'diff.txt'), 'bbbb')
        put(join(l, 'sub', 'deep', 'f.txt'), 'f')
        return { l, r }
      }
      interface Row {
        Path: string
        Status: string
        Action: string
        IsFolder: boolean
      }
      const compare = async (args: string): Promise<Row[]> =>
        JSON.parse(await evaluate(`ConvertTo-Json -Compress -InputObject @(Compare-PcFolder ${args} | Select-Object Path, Status, Action, IsFolder)`)) as Row[]
      const statuses = (rows: Row[]): string[] => rows.map((r) => `${r.Path}:${r.Status}:${r.Action}`)

      beforeAll(async () => {
        base = join(root, 'dirsync')
        mkdirSync(base, { recursive: true })
        copy = join(userDir, 'DirSync')
        cpSync(resolve(__dirname, '../resources/plugins/DirSync'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'DirSync')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('DirSync'))).toEqual([])
        expect(def.commands.map((c) => c.name)).toContain('dirsync-compare')
      }, 60000)

      afterAll(async () => {
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcFileHash hashes like Get-FileHash', async () => {
        const f = join(base, 'hash.bin')
        writeFileSync(f, Buffer.alloc(3 * 2 ** 20 + 17, 5))
        for (const alg of ['SHA256', 'SHA1', 'MD5']) {
          expect(await evaluate(`(Get-PcFileHash -LiteralPath ${q(f)} -Algorithm ${alg}).Hash -eq (Get-FileHash -LiteralPath ${q(f)} -Algorithm ${alg}).Hash`)).toBe('True')
        }
        expect(await evaluate(`$h = Get-ChildItem -LiteralPath ${q(base)} -Filter hash.bin | Get-PcFileHash; "$($h.Algorithm) $($h.Length) $($h.Path -eq ${q(f)})"`)).toBe(`SHA256 ${3 * 2 ** 20 + 17} True`)
        expect(await evaluate(`try { Get-PcFileHash -LiteralPath ${q(base)} -ErrorAction Stop } catch { $_.Exception.Message }`)).toMatch(/Not a file/)
      }, 30000)

      it('Compare-PcFolder: statuses, suggested actions by mode, content, masks and depth', async () => {
        const { l, r } = pair()
        expect(statuses(await compare(`${q(l)} ${q(r)} -IncludeEqual`))).toEqual([
          'diff.txt:Differs:Skip',
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:ToLeft',
          'same.txt:Equal:None',
          'sub:LeftOnly:ToRight',
        ])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Mode ToRight -Mirror`))).toEqual([
          'diff.txt:Differs:ToRight',
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:DeleteRight',
          'sub:LeftOnly:ToRight',
        ])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Mode ToLeft`))).toEqual([
          'diff.txt:Differs:ToLeft',
          'left.txt:LeftOnly:Skip',
          'newer.txt:LeftNewer:Skip',
          'right.txt:RightOnly:ToLeft',
          'sub:LeftOnly:Skip',
        ])
        // Same size and time, other bytes: equal without -Content, different with it.
        writeFileSync(join(r, 'same.txt'), 'SAME')
        const t = statSync(join(l, 'same.txt')).mtime
        utimesSync(join(r, 'same.txt'), t, t)
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name same`))).toEqual([])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name same -Content`))).toEqual(['same.txt:Differs:Skip'])
        // Masks pick files inside a one-sided folder (each listed); -Depth 0 leaves folders out.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name 'f.*'`))).toEqual(['sub\\deep\\f.txt:LeftOnly:ToRight'])
        expect(statuses(await compare(`${q(l)} ${q(r)} -Depth 0 -Exclude diff*, same*`))).toEqual([
          'left.txt:LeftOnly:ToRight',
          'newer.txt:LeftNewer:ToRight',
          'right.txt:RightOnly:ToLeft',
        ])
        // An hour apart within the tolerance: equal with -IgnoreHourShift.
        const n = statSync(join(l, 'newer.txt')).mtime
        writeFileSync(join(r, 'newer.txt'), 'new')
        utimesSync(join(r, 'newer.txt'), new Date(n.getTime() - 3600_000), new Date(n.getTime() - 3600_000))
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name newer -IgnoreHourShift`))).toEqual([])
        expect(await evaluate(`try { Compare-PcFolder ${q(l)} ${q(join(l, 'sub'))} -ErrorAction Stop } catch { $_.Exception.Message }`)).toMatch(/two separate folders/)
      }, 30000)

      it('Sync-PcFolder copies, deletes only with -Delete (to the Recycle Bin), and skips what changed since the compare', async () => {
        const { l, r } = pair()
        const read = (p: string): string => readFileSync(p, 'utf8')
        writeFileSync(join(r, 'extra.txt'), 'x')
        await evaluate(`$global:pcSync = @(Compare-PcFolder ${q(l)} ${q(r)} -Mode ToRight -Mirror)`)
        // Changed after the compare: left alone, with a warning.
        writeFileSync(join(l, 'left.txt'), 'changed')
        const summary = await evaluate(`$s = $pcSync | Sync-PcFolder -WarningVariable w 3>$null; "$($s.Copied)/$($s.ToCopy) $($s.Deleted)/$($s.ToDelete) $($s.Changed) $($w -join '|')"`)
        expect(summary).toBe('3/3 0/0 1 Skipped, changed since the compare: left.txt|2 items marked for deletion were left alone (use -Delete).')
        expect(read(join(r, 'newer.txt'))).toBe('new')
        expect(read(join(r, 'diff.txt'))).toBe('aaa')
        expect(read(join(r, 'sub', 'deep', 'f.txt'))).toBe('f')
        expect(existsSync(join(r, 'left.txt'))).toBe(false)
        expect(existsSync(join(r, 'extra.txt'))).toBe(true)
        // Copied files keep their time: a new compare finds them equal.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Name newer, diff`))).toEqual([])
        const del = await evaluate(`$s = $pcSync | Where-Object Action -like 'Delete*' | Sync-PcFolder -Delete; "$($s.Deleted)/$($s.ToDelete)"`)
        expect(del).toBe('2/2')
        expect(existsSync(join(r, 'extra.txt'))).toBe(false)
        expect(existsSync(join(r, 'right.txt'))).toBe(false)
      }, 30000)

      it('the dialog compares; the list shows the differences, its keys change actions in place; F9 synchronizes', async () => {
        const { l, r } = pair()
        let ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-DirCompareDialog ${q(l)} ${q(r)}` })
        const d = await ev
        expect(d).toMatchObject({ title: 'Compare and synchronize folders', ok: 'Compare' })
        expect(d.fields.map((f) => f.name)).toEqual(['Left', 'Right', 'Mode', 'Mirror', 'Subfolders', 'Mask', 'Content', 'Tolerance', 'IgnoreHourShift'])
        let shown = waitFor(s, 'list')
        const values = { Left: l, Right: r, Mode: 'Both ways', Mirror: false, Subfolders: true, Mask: '* | zzz*', Content: false, Tolerance: 2, IgnoreHourShift: false }
        expect((await s.request('dialogOk', { dialog: d.id, values }))?.success).toBe(true)
        expect(await evaluate('(Get-History -Count 1).CommandLine')).toBe(`Compare-DirSync ${q(l)} ${q(r)} -Mode TwoWay -Exclude 'zzz*'`)
        let list = await shown
        expect(list.id).toBe('dirsync')
        expect(list.title).toContain('5 differences')
        expect(list.format?.columns.map((c) => c.label)).toEqual(['Action', 'Status', 'Path', 'Left size', 'Left date', 'Right size', 'Right date', 'Note'])
        expect(list.actions?.map((a) => a.chord)).toEqual(['Ctrl+Right', 'Ctrl+Left', 'Ctrl+K', 'Ctrl+Del', 'Ctrl+Z', 'Ctrl+E', 'Ctrl+R', 'F9'])
        const byName = (n: string): string => list.items.find((i) => i.n === n)!.p
        expect(byName('right.txt')).toBe(join(r, 'right.txt'))
        expect(byName('newer.txt')).toBe(join(l, 'newer.txt'))
        // The list's selection: newer.txt goes right to left instead, and right.txt cannot go right.
        s.setSelection({ dir: l, provider: 'FileSystem', selected: [byName('newer.txt'), byName('right.txt')], cursor: null }, { dir: r, provider: 'FileSystem', selected: [], cursor: null })
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: list.actions!.find((a) => a.chord === 'Ctrl+Left')!.script! })
        list = await shown
        expect(list.id).toBe('dirsync')
        const action = (path: string): Promise<string> => evaluate(`($DirSync.Items | Where-Object Path -eq ${q(path)}).Action`)
        expect(await action('newer.txt')).toBe('ToLeft')
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: 'Set-DirSyncAction ToRight $selPaths 3>$null' })
        await shown
        expect(await action('right.txt')).toBe('ToLeft')
        expect(await action('newer.txt')).toBe('ToRight')
        // Delete works on one-sided items only; Ctrl+Z goes back to the suggestion.
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: `Set-DirSyncAction Delete ${q(join(r, 'right.txt'))}` })
        await shown
        expect(await action('right.txt')).toBe('DeleteRight')
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: `Set-DirSyncAction Delete ${q(join(l, 'diff.txt'))} 3>$null` })
        await shown
        expect(await action('diff.txt')).toBe('Skip')
        // Equal files show on request.
        shown = waitFor(s, 'list')
        await s.request('run', { kind: 'typed', script: 'Switch-DirSyncEqual' })
        expect((await shown).items.map((i) => i.n)).toContain('same.txt')

        // F9: what will happen; deletions only when checked; OK types Sync-DirSync, which compares again.
        ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: 'Show-DirSyncDialog' })
        const sd = await ev
        expect(sd).toMatchObject({ ok: 'Synchronize', job: true, preview: true })
        expect(sd.fields[0]).toMatchObject({ name: 'Delete', type: 'bool' })
        const preview = (await s.request('dialogPreview', { dialog: sd.id, values: { Delete: false } })) as DialogPreview
        expect(preview.columns).toEqual(['Action', 'Path', 'Size'])
        expect(preview.rows.map((row) => row.join(' '))).toEqual(['→ left.txt 1', '→ newer.txt 3', 'kept right.txt 1', '→ sub\\ '])
        shown = waitFor(s, 'list')
        expect((await s.request('dialogOk', { dialog: sd.id, values: { Delete: false } }))?.success).toBe(true)
        list = await shown
        expect(readFileSync(join(r, 'newer.txt'), 'utf8')).toBe('new')
        expect(readFileSync(join(r, 'sub', 'deep', 'f.txt'), 'utf8')).toBe('f')
        expect(existsSync(join(r, 'right.txt'))).toBe(true)
        // What is left: diff.txt (skipped) and right.txt (kept), suggested again by the new compare.
        expect(statuses(await compare(`${q(l)} ${q(r)} -Exclude same*`))).toEqual(['diff.txt:Differs:Skip', 'right.txt:RightOnly:ToLeft'])
      }, 60000)

      it('Start-PcJob Sync runs the sync as a job', async () => {
        const { l, r } = pair()
        await evaluate(`$global:pcSync = @(Compare-PcFolder ${q(l)} ${q(r)} -Mode ToRight -Mirror)`)
        expect((await s.request('run', { kind: 'typed', script: 'Start-PcJob Sync -InputObject $pcSync -Delete | Out-Null' }))?.success).toBe(true)
        expect(await evaluate("$j = Get-Job -Name 'Sync 5 items' | Select-Object -Last 1; $null = $j | Wait-Job -Timeout 30; $j.State")).toBe('Completed')
        expect(readFileSync(join(r, 'left.txt'), 'utf8')).toBe('l')
        expect(existsSync(join(r, 'right.txt'))).toBe(false)
        expect(await evaluate("try { Start-PcJob Sync } catch { $_.Exception.Message }")).toMatch(/needs the items/)
      }, 60000)
    })

    describe('CloudDrives (shipped)', () => {
      // A cloud folder through PWSHCMD_CLOUD_ROOTS: NTFS keeps the pinned/unpinned attributes on any file, so the
      // cmdlets and the plugin work on it like on a OneDrive folder (the recall attributes only a provider sets are
      // covered by CloudFiles.StateOf below).
      let copy = ''
      let cloud = ''
      let outside = ''
      const PINNED = 0x80000
      const UNPINNED = 0x100000
      const attrs = async (path: string): Promise<number> => Number(await evaluate(`[int][IO.File]::GetAttributes(${q(path)})`))
      const state = async (path: string): Promise<string> => evaluate(`(Get-PcCloudState -LiteralPath ${q(path)}).State`)
      /** The Cloud column: headed and filled with symbols (\u2601 online-only, \u2713 available, \u25CF always keep). */
      const CLOUD = '\u2601'

      beforeAll(async () => {
        cloud = join(root, 'cloud', 'Test Cloud')
        outside = join(root, 'cloud-outside')
        mkdirSync(join(cloud, 'Photos', 'deep'), { recursive: true })
        mkdirSync(outside, { recursive: true })
        writeFileSync(join(cloud, 'a.txt'), 'a')
        writeFileSync(join(cloud, 'Photos', 'p.jpg'), 'p')
        writeFileSync(join(cloud, 'Photos', 'deep', 'q.jpg'), 'q')
        writeFileSync(join(outside, 'o.txt'), 'o')
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${cloud}`)}`)
        copy = join(userDir, 'CloudDrives')
        cpSync(resolve(__dirname, '../resources/plugins/CloudDrives'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'CloudDrives')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('CloudDrives'))).toEqual([])
        // The pool is replaced in the background: wait until its listings have the column.
        for (let i = 0; i < 50; i++) {
          const l = (await s.request('list', { path: cloud }).catch(() => null)) as Listing | null
          if (l?.columns?.some((c) => c.name === CLOUD) && l.items.some((it) => it.c?.some(Boolean))) break
          await new Promise((r) => setTimeout(r, 200))
        }
      }, 60000)

      afterAll(async () => {
        await evaluate("Remove-Item Env:PWSHCMD_CLOUD_ROOTS -ErrorAction Ignore; Set-Location -LiteralPath $HOME")
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcCloudRoot and Get-PcCloudState', async () => {
        const roots = JSON.parse(await evaluate('ConvertTo-Json -Compress -InputObject @(Get-PcCloudRoot | Where-Object Provider -eq TestCloud)')) as unknown[]
        expect(roots).toEqual([{ Name: 'Test Cloud', Provider: 'TestCloud', Path: cloud, OnDemand: true }])
        expect(await state(join(cloud, 'a.txt'))).toBe('Available')
        expect(await state(cloud)).toBe('Available')
        expect(await state(join(outside, 'o.txt'))).toBe('None')
        expect(await evaluate(`(Get-ChildItem -LiteralPath ${q(cloud)} | Get-PcCloudState | ForEach-Object State) -join ','`)).toBe('Available,Available')
        expect(await evaluate(`try { Get-PcCloudState -LiteralPath ${q(join(cloud, 'nope'))} -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }`)).toMatch(/^PathNotFound/)
        // The recall attributes a provider sets: pinned wins, then unpinned, recall on access/open or offline.
        expect(await evaluate("'{0},{1},{2},{3},{4}' -f ([PwshCommander.Bridge.CloudFiles]::StateOf(0x20)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x400020)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x40010)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x1020)), ([PwshCommander.Bridge.CloudFiles]::StateOf(0x480020))")).toBe(
          'Available,OnlineOnly,OnlineOnly,OnlineOnly,AlwaysKeep',
        )
      }, 30000)

      it('Set-PcCloudState pins, frees and resets a file and a folder with everything in it', async () => {
        const a = join(cloud, 'a.txt')
        const photos = join(cloud, 'Photos')
        const deep = join(photos, 'deep', 'q.jpg')
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState -LiteralPath ${q(a)}, ${q(photos)} -State AlwaysKeep` }))?.success).toBe(true)
        for (const p of [a, photos, join(photos, 'p.jpg'), deep]) expect((await attrs(p)) & (PINNED | UNPINNED)).toBe(PINNED)
        expect(await state(deep)).toBe('AlwaysKeep')
        // Other attributes stay.
        expect((await attrs(a)) & 0x20).toBe(0x20)
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState ${q(photos)} OnlineOnly` }))?.success).toBe(true)
        expect((await attrs(deep)) & (PINNED | UNPINNED)).toBe(UNPINNED)
        expect(await state(photos)).toBe('OnlineOnly')
        expect((await attrs(a)) & PINNED).toBe(PINNED)
        expect((await s.request('run', { kind: 'typed', script: `Set-PcCloudState -LiteralPath ${q(photos)}, ${q(a)} -State Available` }))?.success).toBe(true)
        for (const p of [a, photos, deep]) expect((await attrs(p)) & (PINNED | UNPINNED)).toBe(0)
        // -WhatIf changes nothing; outside a cloud folder is an error, and nothing changes there either.
        await evaluate(`Set-PcCloudState -LiteralPath ${q(a)} -State AlwaysKeep -WhatIf`)
        expect((await attrs(a)) & PINNED).toBe(0)
        expect(await evaluate(`try { Set-PcCloudState -LiteralPath ${q(join(outside, 'o.txt'))} -State AlwaysKeep -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }`)).toMatch(/^NotInCloudFolder/)
        expect((await attrs(join(outside, 'o.txt'))) & PINNED).toBe(0)
      }, 30000)

      it('lists the folder as a drive with the cloud icon, adds the column, the commands and the hotlist entry', async () => {
        const drives = (await s.request('drives', {})) as DriveInfo[]
        expect(drives.find((d) => d.name === 'Test-Cloud')).toMatchObject({ provider: 'FileSystem', description: 'Test Cloud', icon: 'cloud', path: 'Test-Cloud:\\' })
        expect(drives.find((d) => d.name === 'C')?.icon ?? null).toBeNull()
        // The drive works in the terminal and lists as the real folder.
        expect(await evaluate("(Get-ChildItem Test-Cloud:\\ -Name) -join ','")).toBe('Photos,a.txt')
        expect(((await s.request('list', { path: 'Test-Cloud:\\' })) as Listing).path).toBe(cloud)

        await evaluate(`Set-PcCloudState -LiteralPath ${q(join(cloud, 'a.txt'))} -State AlwaysKeep; Set-PcCloudState -LiteralPath ${q(join(cloud, 'Photos'))} -State OnlineOnly`)
        const l = (await s.request('list', { path: cloud })) as Listing
        const col = l.columns!.findIndex((c) => c.name === CLOUD)
        expect(col).toBeGreaterThanOrEqual(0)
        const cell = (n: string): string | undefined => l.items.find((i) => i.n === n)?.c?.[col]
        expect(cell('a.txt')).toBe('\u25CF')
        expect(cell('Photos')).toBe('\u2601')
        // Only in cloud folders.
        expect(((await s.request('list', { path: outside })) as Listing).columns?.some((c) => c.name === CLOUD) ?? false).toBe(false)

        const { def } = await reload()
        const scoped = def.commands.filter((c) => c.name.startsWith('cloud-'))
        expect(scoped.map((c) => c.name)).toEqual(['cloud-keep', 'cloud-free', 'cloud-auto'])
        for (const c of scoped) expect(c.scope).toEqual({ provider: ['FileSystem'], path: expect.arrayContaining([cloud]) })
        const titles = def.menu.map((m) => m.title)
        expect(titles.slice(titles.indexOf('Calculate size') + 1)).toEqual(expect.arrayContaining(['Always keep on this device', 'Free up space', 'Stop always keeping']))
        expect(def.hotlist?.find((h) => h.title === 'Cloud drives')).toBeDefined()
      }, 60000)

      it('replaces its drive when the folder moves and removes it when the plugin is off', async () => {
        const moved = join(root, 'cloud-moved', 'Test Cloud')
        mkdirSync(moved, { recursive: true })
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${moved}`)}`)
        await reload()
        expect(await evaluate("(Get-PSDrive Test-Cloud).Root")).toBe(moved)
        expect(await evaluate("[bool](Get-PSDrive Test-Cloud-2 -ErrorAction Ignore)")).toBe('False')
        await reload(['CloudDrives'])
        expect(await evaluate("[bool](Get-PSDrive Test-Cloud -ErrorAction Ignore)")).toBe('False')
        await evaluate(`$env:PWSHCMD_CLOUD_ROOTS = ${q(`TestCloud|Test Cloud|${cloud}`)}`)
        await reload()
        expect(await evaluate("(Get-PSDrive Test-Cloud).Root")).toBe(cloud)
      }, 60000)
    })

    describe.skipIf(!hasGit)('Git (shipped)', () => {
      let copy = ''
      let repo = ''
      const git = (...args: string[]): string =>
        execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

      /** Lists a folder and waits for the decorate event that answers it. */
      const decorated = async (path: string): Promise<{ l: Listing; e: DecorateEvent }> => {
        const events: DecorateEvent[] = []
        const on = (e: BridgeEvent): void => void (e.t === 'decorate' && events.push(e))
        s.on('event', on)
        try {
          const l = await s.request('list', { path })
          expect(l.decorate).toBeTruthy()
          const deadline = Date.now() + 15000
          let e: DecorateEvent | undefined
          while (!(e = events.find((x) => x.ids.includes(l.decorate!))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
          expect(e).toBeTruthy()
          return { l, e: e! }
        } finally {
          s.off('event', on)
        }
      }
      const cells = (l: Listing, e: DecorateEvent): Record<string, string> =>
        Object.fromEntries((e.columns.Git ?? []).map(([i, t]) => [l.items[i].n, t]))
      const styles = (l: Listing, e: DecorateEvent): Record<string, unknown> =>
        Object.fromEntries(e.styles.map(([i, k]) => [l.items[i].n, e.palette[k]]))

      beforeAll(async () => {
        repo = join(root, 'gitrepo')
        mkdirSync(join(repo, 'sub'), { recursive: true })
        git('init', '-q', '-b', 'main')
        git('config', 'user.name', 'Test')
        git('config', 'user.email', 'test@example.invalid')
        git('config', 'commit.gpgsign', 'false')
        writeFileSync(join(repo, '.gitignore'), 'bin/\n')
        for (const f of ['a.txt', 'b.txt', 'gone.txt', join('sub', 'c.txt')]) writeFileSync(join(repo, f), 'one\n')
        git('add', '-A')
        git('commit', '-q', '-m', 'first')
        writeFileSync(join(repo, 'a.txt'), 'two\n') // modified in the work tree
        writeFileSync(join(repo, 'b.txt'), 'two\n')
        git('add', 'b.txt') // staged
        writeFileSync(join(repo, join('sub', 'c.txt')), 'two\n')
        rmSync(join(repo, 'gone.txt'))
        writeFileSync(join(repo, 'new ü.txt'), 'n\n') // untracked, a space and a non-ASCII name
        mkdirSync(join(repo, 'newdir', 'deep'), { recursive: true })
        writeFileSync(join(repo, 'newdir', 'deep', 'x.txt'), 'x\n') // an untracked folder: one entry, newdir/
        mkdirSync(join(repo, 'bin'), { recursive: true })
        writeFileSync(join(repo, 'bin', 'out.dll'), 'b') // ignored
        copy = join(userDir, 'Git')
        cpSync(resolve(__dirname, '../resources/plugins/Git'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Git')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Git'))).toEqual([])
        // The pool is replaced in the background: wait until its listings tag the repository.
        for (let i = 0; i < 50; i++) {
          const l = (await s.request('list', { path: repo }).catch(() => null)) as Listing | null
          if (l?.tags?.includes('git-status')) break
          await new Promise((r) => setTimeout(r, 200))
        }
      }, 60000)

      afterAll(async () => {
        await evaluate('Set-Location -LiteralPath $HOME')
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('parses porcelain v2: branch, renames, conflicts, submodules, untracked and ignored folders', async () => {
        const records = [
          '# branch.oid 0123456789abcdef0123456789abcdef01234567',
          '# branch.head feature/x',
          '# branch.upstream origin/feature/x',
          '# branch.ab +3 -1',
          '1 .M N... 100644 100644 100644 aaaa bbbb src/a b.cs',
          '1 M. S..U 160000 160000 160000 aaaa bbbb lib/mod',
          '2 R. N... 100644 100644 100644 aaaa bbbb R100 docs/new.md',
          'docs/old.md',
          'u UU N... 100644 100644 100644 100644 aaaa bbbb cccc src/conflict.cs',
          '? new dir/',
          '! obj/',
        ]
        const s2 = `([PwshCommander.Bridge.GitStatusParser]::Parse((${records.map(q).join(', ')}) -join [char]0, 'C:\\r'))`
        expect(await evaluate(`$p = ${s2}; '{0}|{1}|{2}|{3}|{4}' -f $p.Branch, $p.Head, $p.Upstream, $p.Ahead, $p.Behind`)).toBe('feature/x|0123456|origin/feature/x|3|1')
        const items = JSON.parse(
          await evaluate(`ConvertTo-Json -Compress -InputObject @(${s2}.Items | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.Path, $_.XY, $_.Kind, $_.OrigPath, $_.IsFolder, $_.Submodule })`),
        ) as string[]
        expect(items).toEqual([
          'src\\a b.cs| M|Modified||False|False',
          'lib\\mod|M |Modified||False|True',
          'docs\\new.md|R |Renamed|docs\\old.md|False|False',
          'src\\conflict.cs|UU|Conflict||False|False',
          'new dir|??|Untracked||True|False',
          'obj||Ignored||True|False',
        ])
        // Folders take the strongest kind under them; inside an untracked folder everything is untracked.
        expect(await evaluate(`$p = ${s2}; $m = $p.StatesFor('C:\\r', [string[]]('src', 'docs', 'lib', 'obj', 'x')); ($m.Keys | Sort-Object | ForEach-Object { '{0}={1}/{2}' -f $_, $m[$_].XY, $m[$_].Kind }) -join ','`)).toBe(
          'docs= M/Renamed,lib= M/Modified,obj=/Ignored,src=UU/Conflict',
        )
        expect(await evaluate(`(${s2}.StateOf('C:\\r\\new dir\\deep\\f.txt')).Kind`)).toBe('Untracked')
        expect(await evaluate(`'{0}' -f ([PwshCommander.Bridge.GitStatusParser]::Parse(('# branch.oid (initial)', '# branch.head (detached)') -join [char]0, 'C:\\r')).Head`)).toBe('')
      }, 30000)

      it('Get-PcGitRoot finds the work tree without a process; Get-PcGitStatus reads it', async () => {
        expect(await evaluate(`(Get-PcGitRoot -LiteralPath ${q(join(repo, 'sub'))}).Root`)).toBe(repo)
        expect(await evaluate(`(Get-PcGitRoot -LiteralPath ${q(join(repo, 'a.txt'))}).GitDir`)).toBe(join(repo, '.git'))
        expect(await evaluate(`[bool](Get-PcGitRoot -LiteralPath ${q(join(repo, '.git'))})`)).toBe('False')
        expect(await evaluate(`[bool](Get-PcGitRoot -LiteralPath ${q(root)})`)).toBe('False')
        const st = `(Get-PcGitStatus -LiteralPath ${q(repo)} -Refresh)`
        expect(await evaluate(`$s = ${st}; '{0}|{1}|{2}|{3}' -f $s.Branch, [bool]$s.Head, $s.Error, $s.Operation`)).toBe('main|True||None')
        const items = (await evaluate(`(${st}.Items | ForEach-Object { '{0}={1}' -f $_.Path, $_.Kind } | Sort-Object) -join ','`)).split(',')
        expect(items).toEqual(['a.txt=Modified', 'b.txt=Modified', 'bin=Ignored', 'gone.txt=Deleted', 'new ü.txt=Untracked', 'newdir=Untracked', 'sub\\c.txt=Modified'])
      }, 30000)

      it('tags the work tree and fills the Git column, colours and branch after the listing', async () => {
        const { l, e } = await decorated(repo)
        expect(l.tags).toEqual(['git', 'git-status'])
        expect(l.columns).toEqual([{ name: 'Git', width: 2, align: 'left', deferred: true }])
        expect(cells(l, e)).toEqual({ 'a.txt': ' M', 'b.txt': 'M ', 'new ü.txt': '??', newdir: '??', sub: ' M' })
        expect(styles(l, e)).toEqual({
          'a.txt': { c: 'orange' },
          'b.txt': { c: 'orange' },
          'new ü.txt': { c: 'green' },
          newdir: { c: 'green' },
          sub: { c: 'orange' },
          bin: { d: true },
        })
        expect(e.status).toBe('\u2387 main')
        expect(e.title).toBe(repo)
        expect(e.errors).toEqual({})
        // Inside an untracked folder, everything is untracked.
        const deep = await decorated(join(repo, 'newdir', 'deep'))
        expect(cells(deep.l, deep.e)).toEqual({ 'x.txt': '??' })
      }, 30000)

      it('leaves folders outside a work tree and inside .git alone', async () => {
        for (const path of [root, join(repo, '.git')]) {
          const l = await s.request('list', { path })
          expect(l.tags ?? null).toBeNull()
          expect(l.columns ?? null).toBeNull()
          expect(l.decorate ?? null).toBeNull()
        }
      }, 30000)

      it('keeps the tag but no status where the repository opts out', async () => {
        git('config', 'pwshcommander.status', 'false')
        try {
          await evaluate('[PwshCommander.Bridge.GitRepos]::Clear()')
          expect(await evaluate(`(Get-PcGitRoot -LiteralPath ${q(repo)}).StatusOff`)).toBe('True')
          const l = await s.request('list', { path: repo })
          expect(l.tags).toEqual(['git'])
          expect(l.columns ?? null).toBeNull()
          expect(l.decorate ?? null).toBeNull()
        } finally {
          git('config', '--unset', 'pwshcommander.status')
          await evaluate('[PwshCommander.Bridge.GitRepos]::Clear()')
        }
      }, 30000)

      it('registers its commands, Ctrl+Shift+G and menu entries for work trees only (-Tag git)', async () => {
        const { def } = await reload()
        const names = def.commands.filter((c) => c.name.startsWith('git-')).map((c) => c.name)
        expect(names).toEqual(['git-stage', 'git-unstage', 'git-discard', 'git-diff', 'git-log', 'git-blame', 'git-changes', 'git-commit'])
        for (const c of def.commands.filter((x) => x.name.startsWith('git-'))) expect(c.scope).toEqual({ provider: [], path: [], tag: ['git'] })
        expect(def.keys.find((k) => k.chord === 'Ctrl+Shift+G')).toMatchObject({ action: 'git-changes', scope: { tag: ['git'] } })
        const at = def.menu.findIndex((m) => m.title === 'Stage')
        expect(def.menu[at - 1]).toMatchObject({ separator: true, scope: { tag: ['git'] } })
        expect(def.menu.slice(at, at + 8).map((m) => m.title)).toEqual(['Stage', 'Unstage', 'Discard changes…', 'Diff', 'Log…', 'Blame', 'Changes…', 'Commit…'])
        expect(def.menu.find((m) => m.title === 'Blame')?.target).toBe('file')
      }, 60000)

      describe('commands', () => {
        let work = ''
        const wgit = (...args: string[]): string =>
          execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotepath=off', ...args], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        // git quotes a name with a space here: the quotes are left out.
        const short = (): string[] => wgit('status', '--porcelain=v1', '-uall').replace(/"/g, '').split('\n').filter(Boolean).sort()
        const typed = async (script: string): Promise<boolean | undefined> => (await s.request('run', { kind: 'typed', script }))?.success

        beforeAll(() => {
          work = join(root, 'gitwork')
          mkdirSync(work, { recursive: true })
          wgit('init', '-q', '-b', 'main')
          // The plugin's git runs with the user's config: no line-end conversion here, whatever theirs says.
          wgit('config', 'core.autocrlf', 'false')
          wgit('config', 'user.name', 'Test')
          wgit('config', 'user.email', 'test@example.invalid')
          wgit('config', 'commit.gpgsign', 'false')
          for (const f of ['f.txt', 'g.txt', 'h [1].txt']) writeFileSync(join(work, f), 'one\n')
          wgit('add', '-A')
          wgit('commit', '-q', '-m', 'first')
          writeFileSync(join(work, 'f.txt'), 'two\n')
        })

        it('stages and unstages, also names with brackets (literal pathspecs) and deleted files', async () => {
          writeFileSync(join(work, 'h [1].txt'), 'two\n')
          rmSync(join(work, 'g.txt'))
          expect(await typed(`Add-GitItem ${q(join(work, 'f.txt'))}, ${q(join(work, 'h [1].txt'))}, ${q(join(work, 'g.txt'))}`)).toBe(true)
          expect(short()).toEqual(['D  g.txt', 'M  f.txt', 'M  h [1].txt'])
          // The cached status is read again: the panel's next listing shows the change at once.
          expect(await evaluate(`((Get-PcGitStatus -LiteralPath ${q(work)}).Items | ForEach-Object { "[$($_.XY)]" } | Sort-Object) -join ','`)).toBe('[D ],[M ],[M ]')
          expect(await typed(`Restore-GitItem -Staged ${q(join(work, 'g.txt'))}, ${q(join(work, 'h [1].txt'))}`)).toBe(true)
          expect(short()).toEqual([' D g.txt', ' M h [1].txt', 'M  f.txt'])
          // Outside a work tree: a warning, nothing fails.
          expect(await typed(`Add-GitItem ${q(root)} 3>$null`)).toBe(true)
          expect(await typed(`Restore-GitItem ${q(join(work, 'f.txt'))} 2>$null`)).toBe(false)
        }, 30000)

        it('discards after a preview of what is lost; untracked and newly added files go to the Recycle Bin', async () => {
          writeFileSync(join(work, 'n.txt'), 'new\n')
          writeFileSync(join(work, 'added.txt'), 'added\n')
          wgit('add', 'added.txt')
          const ev = waitFor(s, 'dialog')
          await s.request('run', { kind: 'silent', script: `Show-GitDiscardDialog ${q(work)}` })
          const d = await ev
          expect(d).toMatchObject({ ok: 'Discard', preview: true })
          expect(d.fields[0]).toMatchObject({ name: 'Staged', type: 'bool' })
          const rows = async (staged: boolean): Promise<string[]> => {
            const p = (await s.request('dialogPreview', { dialog: d.id, values: { Staged: staged } })) as DialogPreview
            expect(p.columns).toEqual(['Status', 'Path', 'What happens'])
            return p.rows.map((r, i) => `${r[1]}:${p.states?.[i] ?? ''}`).sort()
          }
          // Without "Also unstage" only work tree changes go: staged ones (f.txt's, the new added.txt) stay.
          expect(await rows(false)).toEqual(['added.txt:muted', 'f.txt:muted', 'g.txt:warning', 'h [1].txt:warning', 'n.txt:error'])
          expect(await rows(true)).toEqual(['added.txt:error', 'f.txt:warning', 'g.txt:warning', 'h [1].txt:warning', 'n.txt:error'])
          // OK types Undo-GitChange with the paths; without "Also unstage" the staged change of f.txt stays.
          expect((await s.request('dialogOk', { dialog: d.id, values: { Staged: false } }))?.success).toBe(true)
          expect(short()).toEqual(['A  added.txt', 'M  f.txt'])
          expect(existsSync(join(work, 'n.txt'))).toBe(false)
          expect(readFileSync(join(work, 'h [1].txt'), 'utf8')).toBe('one\n')
          expect(await typed(`Undo-GitChange ${q(join(work, 'added.txt'))}, ${q(join(work, 'f.txt'))} -Staged`)).toBe(true)
          expect(short()).toEqual([])
          expect(existsSync(join(work, 'added.txt'))).toBe(false)
          expect(readFileSync(join(work, 'f.txt'), 'utf8')).toBe('one\n')
        }, 60000)

        it('commits from the dialog: a message as -m paragraphs, nothing to commit blocks OK', async () => {
          const cmd = (values: string): Promise<string> => evaluate(`try { Get-GitCommitCommand ${q(work)} ${values} } catch { "error: $($_.Exception.Message)" }`)
          expect(await cmd("@{ Message = 'x'; All = $false; Amend = $false }")).toMatch(/^error: Nothing to commit/)
          expect(await cmd("@{ Message = ' '; All = $false; Amend = $true }")).toBe('error: Write a commit message.')
          writeFileSync(join(work, 'f.txt'), 'three\n')
          expect(await cmd("@{ Message = 'x'; All = $true; Amend = $false }")).toBe(`git -C ${q(work)} commit -a -m 'x'`)
          const ev = waitFor(s, 'dialog')
          await s.request('run', { kind: 'silent', script: `Show-GitCommitDialog ${q(work)}` })
          const d = await ev
          expect(d.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['Message:multiline', 'All:bool', 'Amend:bool'])
          const p = (await s.request('dialogPreview', { dialog: d.id, values: { Message: '', All: true, Amend: false } })) as DialogPreview
          expect(p.rows).toEqual([['M', 'f.txt', 'work tree (-a)']])
          const message = "Fix it's quoting\n\nThe body,\ntwo lines."
          expect((await s.request('dialogOk', { dialog: d.id, values: { Message: message, All: true, Amend: false } }))?.success).toBe(true)
          expect(wgit('log', '-1', '--format=%B').trim()).toBe("Fix it's quoting\n\nThe body,\ntwo lines.")
          expect(short()).toEqual([])
        }, 60000)

        it('shows diffs, blame and a commit in the viewer, a log and the changes in the list popup', async () => {
          writeFileSync(join(work, 'f.txt'), 'four\n')
          writeFileSync(join(work, 'new ü.txt'), 'neu\n')
          let view = waitFor(s, 'view')
          expect(await typed(`Show-GitDiff ${q(join(work, 'f.txt'))}, ${q(join(work, 'new ü.txt'))}`)).toBe(true)
          let v = await view
          if (!('text' in v)) throw new Error('a text view was expected')
          expect(v).toMatchObject({ title: 'diff (2 items)', language: 'diff', window: false, truncated: false })
          expect(v.text).toContain('-three\n+four')
          expect(v.text).toContain('+++ b/new ü.txt')

          view = waitFor(s, 'view')
          // A list, as $selPaths is: the first item counts.
          expect(await typed(`Show-GitBlame ${q(join(work, 'f.txt'))}, ${q(join(work, 'new ü.txt'))}`)).toBe(true)
          v = await view
          expect(v).toMatchObject({ title: 'blame f.txt', language: 'text' })

          let list = waitFor(s, 'list')
          expect(await typed(`Show-GitLog ${q(join(work, 'f.txt'))}, ${q(join(work, 'new ü.txt'))}`)).toBe(true)
          const log = await list
          expect(log.id).toBe('git-log')
          expect(log.items).toHaveLength(2)
          expect(log.actions?.map((a) => a.chord)).toEqual(['Enter', 'F3', 'F4', 'Ctrl+C'])
          // Columns sized by their text (Format-Table -AutoSize); the subject, last, takes the rest.
          expect(log.format?.columns.map((c) => `${c.label}:${c.width}`)).toEqual(['Date:10', 'Author:6', 'Hash:9', 'Subject:0'])
          const newest = log.items[0].p
          view = waitFor(s, 'view')
          expect(await typed(`Show-GitCommit ${q(newest)}`)).toBe(true)
          v = await view
          if (!('text' in v)) throw new Error('a text view was expected')
          expect(v.text).toContain("Fix it's quoting")
          expect(v.text).toContain('+three')
          view = waitFor(s, 'view')
          expect(await typed(`Show-GitCommitFile ${q(newest)}`)).toBe(true)
          v = await view
          expect(v).toMatchObject({ text: 'three\n', language: 'txt' })
          // From a panel ($selPaths are paths): the item's last commit.
          view = waitFor(s, 'view')
          expect(await typed(`Show-GitCommit ${q(join(work, 'f.txt'))}`)).toBe(true)
          v = await view
          if (!('text' in v)) throw new Error('a text view was expected')
          expect(v.title).toBe(`${newest.slice(0, 9)} f.txt`)
          expect(v.text).toContain("Fix it's quoting")
          // A hash without a log: the whole commit, in the work tree of the current folder.
          view = waitFor(s, 'view')
          expect(await typed(`Remove-Variable GitLog -Scope Global; Set-Location -LiteralPath ${q(work)}; Show-GitCommit ${newest.slice(0, 7)}`)).toBe(true)
          v = await view
          if (!('text' in v)) throw new Error('a text view was expected')
          expect(v.title).toBe(newest.slice(0, 7))
          expect(v.text).toContain('+three')

          list = waitFor(s, 'list')
          expect(await typed(`Show-GitChanges ${q(work)}`)).toBe(true)
          const changes = await list
          expect(changes.id).toBe('git-changes')
          expect(changes.items.map((i) => `${i.n}=${i.p}`).sort()).toEqual([`f.txt=${join(work, 'f.txt')}`, `new ü.txt=${join(work, 'new ü.txt')}`])
          expect(changes.actions?.map((a) => a.chord)).toEqual(['Ctrl+S', 'Ctrl+U', 'Ctrl+D', 'F3', 'Ctrl+Del', 'Alt+C', 'Ctrl+R'])
          // An action refreshes it in place.
          list = waitFor(s, 'list')
          expect(await typed(`Add-GitItem ${q(join(work, 'f.txt'))}; Update-GitChanges`)).toBe(true)
          expect((await list).items.length).toBe(2)
          expect(short()).toEqual(['?? new ü.txt', 'M  f.txt'])
        }, 60000)
      })
    })

    describe('Processes (shipped)', () => {
      const started: number[] = []
      /** Starts a hidden process from the session (its parent); returns its id. */
      const start = async (file: string, args: string[]): Promise<number> => {
        const id = Number(await evaluate(`(Start-Process ${q(file)} -ArgumentList ${args.map(q).join(', ')} -WindowStyle Hidden -PassThru).Id`))
        expect(id).toBeGreaterThan(0)
        started.push(id)
        // Listings use a shared snapshot up to 0.5 s old: let the next one see the new process.
        await new Promise((r) => setTimeout(r, 600))
        return id
      }
      const alive = async (id: number): Promise<boolean> => (await evaluate(`[bool](Get-Process -Id ${id} -ErrorAction Ignore)`)) === 'True'
      const sleeper = (): Promise<number> => start('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep 120'])
      let copy = ''

      beforeAll(async () => {
        copy = join(userDir, 'Processes')
        cpSync(resolve(__dirname, '../resources/plugins/Processes'), copy, { recursive: true })
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Processes')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Processes'))).toEqual([])
        // The pool is replaced in the background: wait until it has the drive.
        for (let i = 0; i < 50; i++) {
          if (await s.request('list', { path: 'Proc:\\' }).then(() => true, () => false)) break
          await new Promise((r) => setTimeout(r, 200))
        }
      }, 60000)

      afterAll(async () => {
        if (started.length) await s.request('run', { kind: 'silent', script: `Stop-Process -Id ${started.join(', ')} -Force -ErrorAction Ignore` })
        rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        await reload()
      }, 30000)

      it('Get-PcProcess: one snapshot with parents, CPU, memory, user, path and the command line', async () => {
        const child = await sleeper()
        const p = JSON.parse(
          await evaluate(`Get-PcProcess -Id ${child} -Detail | Select-Object Id, ParentId, Name, ImageName, Path, User, WorkingSet, Threads, CommandLine, @{ n = 'Start'; e = { [bool]$_.StartTime } } | ConvertTo-Json -Compress`),
        ) as Record<string, unknown>
        expect(p).toMatchObject({ Id: child, ParentId: sessionPid, Name: 'pwsh', ImageName: 'pwsh.exe', Start: true })
        expect(p.Path).toMatch(/pwsh\.exe$/i)
        expect(p.User).toMatch(/\\/)
        expect(p.WorkingSet).toBeGreaterThan(0)
        expect(p.CommandLine).toMatch(/Start-Sleep 120/)
        expect(await evaluate(`@(Get-PcProcess -ChildOf ${sessionPid}).Id -contains ${child}`)).toBe('True')
        expect(await evaluate("@(Get-PcProcess -ChildOf 0).Id -contains 4; @(Get-PcProcess -Name 'pwsh*').Count -ge 2")).toBe('True\r\nTrue')
        // CPU % is a delta between snapshots; a second one within 500 ms is the same snapshot.
        const cpu = await evaluate('$null = Get-PcProcess; Start-Sleep -Milliseconds 600; $p = Get-PcProcess -Id $PID; $null -ne $p.Cpu -and $p.Cpu -ge 0 -and $p.Cpu -le 100')
        expect(cpu).toBe('True')
        const ms = Number(await evaluate('Start-Sleep -Milliseconds 600; (Measure-Command { Get-PcProcess }).TotalMilliseconds'))
        expect(ms).toBeLessThan(500)
        expect(await evaluate('try { Get-PcProcess -Id 999999999 -ErrorAction Stop } catch { $_.FullyQualifiedErrorId }')).toMatch(/^NoProcessFoundForGivenId/)
      }, 30000)

      it('lists the tree by parent, resolving a path by its last process', async () => {
        const child = await sleeper()
        const root = (await s.request('list', { path: 'Proc:\\' })) as Listing
        expect(root.items.find((i) => i.n === 'System (4)')).toMatchObject({ d: true })
        expect(root.pcDrive).toEqual({ name: 'Proc', ops: ['remove'], refresh: 2000 })
        expect(root.columns?.map((c) => c.name)).toEqual(['CPU %', 'User', 'Path'])
        // The session's own folder, wherever it is in the tree: its last part is what counts.
        const mine = (await s.request('list', { path: `Proc:\\x\\pwsh (${sessionPid})` })) as Listing
        // (A hidden console process has a conhost child: it may well be a folder itself.)
        const entry = mine.items.find((i) => i.n === `pwsh (${child})`)
        expect(entry).toBeDefined()
        expect(entry!.s).toBeGreaterThan(0)
        expect(entry!.m).toBeGreaterThan(0)
        const cols = mine.columns!.map((c) => c.name)
        expect(entry!.c?.[cols.indexOf('Path')]).toMatch(/pwsh\.exe$/i)
        // The session has a child: a folder with a size (its memory), in its parent's listing.
        const parent = await evaluate(`$p = Get-PcProcess -Id (Get-PcProcess -Id $PID).ParentId -ErrorAction Ignore; if ($p) { "Proc:\\$($p.Name) ($($p.Id))" } else { 'Proc:\\' }`)
        const up = (await s.request('list', { path: parent })) as Listing
        const self = up.items.find((i) => i.n === `pwsh (${sessionPid})`)
        expect(self).toMatchObject({ d: true })
        expect(self!.s).toBeGreaterThan(0)
        // A name that does not match the process (a reused id): no such folder, as for a process that exited.
        await expect(s.request('list', { path: `Proc:\\notpwsh (${sessionPid})` })).rejects.toThrow(/does not exist/)
        expect(await evaluate(`Test-Path -LiteralPath 'Proc:\\notpwsh (${child})'; Test-Path -LiteralPath 'Proc:\\pwsh (${child})'`)).toBe('False\r\nTrue')
        // Format view and F3 (the item's properties, its list view).
        const fmt = (await s.request('list', { path: `Proc:\\pwsh (${sessionPid})`, format: true })) as Listing
        expect(fmt.format?.columns.map((c) => c.label)).toEqual(['Name', 'PID', 'CPU %', 'Memory (MB)', 'Private (MB)', 'Threads', 'User', 'Started', 'Path'])
        const head = (await s.request('read', { path: `Proc:\\pwsh (${child})`, max: 65536 })) as { text: string; binary: boolean }
        expect(head.binary).toBe(false)
        expect(head.text).toMatch(/Process id\s*: \d+/)
        expect(head.text).toMatch(/Command line\s*: [\s\S]*Start-Sleep 120/) // (Format-List wraps long values)
      }, 30000)

      it('lists every process flat in Proc:\\All, where they resolve and kill like in the tree', async () => {
        const child = await sleeper()
        const root = (await s.request('list', { path: 'Proc:\\' })) as Listing
        expect(root.items.find((i) => i.n === 'All')).toMatchObject({ d: true })
        const all = (await s.request('list', { path: 'Proc:\\All' })) as Listing
        expect(all.items.length).toBeGreaterThan(root.items.length)
        expect(all.items.every((i) => !i.d)).toBe(true)
        // The session has a child, yet here it is no folder.
        expect(all.items.find((i) => i.n === `pwsh (${sessionPid})`)).toMatchObject({ d: false })
        expect(all.items.find((i) => i.n === 'System (4)')).toBeDefined()
        expect(all.columns?.map((c) => c.name)).toEqual(['CPU %', 'User', 'Path'])
        expect(await evaluate(`(Get-Item -LiteralPath 'Proc:\\All\\pwsh (${sessionPid})').PSIsContainer; (Get-ProcessItem 'Proc:\\All').Count`)).toBe('False\r\n0')
        expect(await evaluate("try { Remove-Item -LiteralPath 'Proc:\\All' -Recurse -Force -ErrorAction Stop } catch { $_.Exception.Message }")).toMatch(/cannot be removed/)
        await s.request('run', { kind: 'silent', script: `Remove-Item -LiteralPath 'Proc:\\All\\pwsh (${child})' -Recurse -Force` })
        expect(await alive(child)).toBe(false)
      }, 30000)

      it('kills with Remove-Item and through its dialog, with and without the child processes', async () => {
        const one = await sleeper()
        // -Recurse: its conhost child makes it a folder, and Remove-Item would ask first.
        await s.request('run', { kind: 'silent', script: `Remove-Item -LiteralPath 'Proc:\\pwsh (${one})' -Recurse -Force` })
        expect(await alive(one)).toBe(false)

        const two = await sleeper()
        let ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessKillDialog 'Proc:\\pwsh (${two})'` })
        let d = await ev
        expect(d).toMatchObject({ title: 'Kill pwsh (' + two + ')', ok: 'Kill', preview: true })
        expect(d.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['Tree:bool'])
        const preview = (await s.request('dialogPreview', { dialog: d.id, values: { Tree: false } })) as DialogPreview
        expect(preview.columns).toEqual(['Name', 'PID', 'User', 'Path'])
        // Without Tree: only the process itself, not its conhost.
        expect(preview.rows.map((r) => r.slice(0, 2))).toEqual([['pwsh', String(two)]])
        expect((await s.request('dialogOk', { dialog: d.id, values: { Tree: false } }))?.success).toBe(true)
        expect(await alive(two)).toBe(false)

        // cmd running ping: a parent with a child.
        const cmd = await start('cmd.exe', ['/c', 'ping -n 120 127.0.0.1 >nul'])
        let ping = 0
        for (let i = 0; i < 50 && !ping; i++) {
          ping = Number(await evaluate(`@(Get-PcProcess -ChildOf ${cmd} | Where-Object Name -eq 'PING')[0].Id`)) || 0
          if (!ping) await new Promise((r) => setTimeout(r, 100))
        }
        expect(ping).toBeGreaterThan(0)
        ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessKillDialog 'Proc:\\cmd (${cmd})' -Tree` })
        d = await ev
        const tree = (await s.request('dialogPreview', { dialog: d.id, values: { Tree: true } })) as DialogPreview
        // The parent first, its children indented (conhost too, for a hidden console).
        expect(tree.rows[0].slice(0, 2)).toEqual(['cmd', String(cmd)])
        expect(tree.rows.map((r) => r.slice(0, 2))).toContainEqual(['  PING', String(ping)])
        expect((await s.request('dialogOk', { dialog: d.id, values: { Tree: true } }))?.success).toBe(true)
        expect([await alive(cmd), await alive(ping)]).toEqual([false, false])
      }, 60000)

      it('sets the priority, shows the executable in the other panel, and refuses properties of a non-file', async () => {
        const child = await sleeper()
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-ProcessPriorityDialog 'Proc:\\pwsh (${child})'` })
        const d = await ev
        // The default is the process's priority now: a child inherits ours (CI runners run below normal).
        const now = await evaluate(`(Get-Process -Id ${child}).PriorityClass`)
        expect(d.fields).toEqual([expect.objectContaining({ name: 'Priority', type: 'choice', default: now })])
        const want = now === 'Idle' ? 'BelowNormal' : 'Idle'
        expect((await s.request('dialogOk', { dialog: d.id, values: { Priority: want } }))?.success).toBe(true)
        expect(await evaluate(`(Get-Process -Id ${child}).PriorityClass`)).toBe(want)

        const exe = await evaluate(`(Get-PcProcess -Id ${child}).Path`)
        s.setSelection(
          { dir: `Proc:\\pwsh (${sessionPid})`, provider: 'PcScript', selected: [], cursor: `Proc:\\pwsh (${sessionPid})\\pwsh (${child})` },
          { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        )
        const sel = waitFor(s, 'select')
        await s.request('run', { kind: 'typed', script: 'Show-ProcessFile $selPaths' })
        expect(await sel).toMatchObject({ side: 'other', dir: dirname(exe), names: ['pwsh.exe'] })

        expect(await evaluate("try { Show-PcProperties -LiteralPath 'Proc:\\' -ErrorAction Stop } catch { $_.Exception.Message }")).toMatch(/not a file or folder on disk/)
      }, 30000)
    })
  })

  // The shipped Containers plugin (#28) against a fake docker/podman (tests/fixtures/fakeContainerCli.mjs).
  describe('Containers plugin', () => {
    let fake = ''
    let copy = ''
    let saved = ''
    let sys = ''
    const vars = ['PATH', 'PWSHCMD_CONTAINER_CLI', 'PWSHCMD_CONTAINER_TIMEOUT']
    const setEnv = (values: (string | null)[]): Promise<unknown> =>
      s.request('run', {
        kind: 'silent',
        script: vars.map((v, i) => `[Environment]::SetEnvironmentVariable(${q(v)}, ${values[i] === null ? '$null' : q(values[i]!)})`).join('; '),
      })
    /** The CLI calls since the last look, without the listings and inspects the panels make on their own. */
    const calls = (all = false): string[] => {
      const file = join(fake, 'calls.log')
      const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []
      writeFileSync(file, '')
      return all ? lines : lines.filter((l) => !/ (ps|images|ls) .*--format json$|inspect /.test(l))
    }
    const list = (path: string): Promise<Listing> => s.request('list', { path }) as Promise<Listing>
    /** Lists once the pool has the plugin (it is replaced in the background after a reload). */
    const listWhenReady = async (path: string): Promise<Listing> => {
      for (let i = 0; i < 100; i++) {
        const l = await list(path).catch(() => null)
        if (l) return l
        await new Promise((r) => setTimeout(r, 200))
      }
      return list(path)
    }
    const err = (cmd: string): Promise<string> => evaluate(`try { ${cmd} -ErrorAction Stop | Out-Null; 'no error' } catch { $_.Exception.Message }`)
    const mode = (m: string): void => writeFileSync(join(fake, 'mode.txt'), m)
    /** Waits past the plugin's 2 s cache of CLI output, so the next listing calls the CLI again. */
    const pastCache = (): Promise<void> => new Promise((r) => setTimeout(r, 2100))

    beforeAll(async () => {
      fake = join(root, 'fake-container-cli')
      mkdirSync(fake, { recursive: true })
      const script = resolve(__dirname, 'fixtures/fakeContainerCli.mjs')
      for (const flavour of ['docker', 'podman'])
        writeFileSync(join(fake, `${flavour}.cmd`), `@echo off\r\nset "FAKE_CONTAINER_DIR=%~dp0"\r\n"${process.execPath}" "${script}" ${flavour} %*\r\nexit /b %errorlevel%\r\n`)
      copy = join(userDir, 'Containers')
      cpSync(resolve(__dirname, '../resources/plugins/Containers'), copy, { recursive: true })
      saved = await evaluate(`@(${vars.map((v) => `[Environment]::GetEnvironmentVariable(${q(v)})`).join(', ')}) | ConvertTo-Json -Compress`)
      sys = await evaluate('[Environment]::SystemDirectory')
      await setEnv([`${fake};${sys}`, null, null])
    }, 30000)

    afterAll(async () => {
      await setEnv(JSON.parse(saved) as (string | null)[])
      rmSync(copy, { recursive: true, force: true })
      await reload()
    }, 30000)

    it('registers nothing without docker or podman', async () => {
      // An empty folder, not System32: GitHub's Windows runners have docker.exe there.
      const empty = join(root, 'empty-path')
      mkdirSync(empty, { recursive: true })
      await setEnv([empty, null, null])
      try {
        const { def, plugins } = await reload()
        expect(plugins.find((p) => p.name === 'Containers')).toMatchObject({ status: 'ok', source: 'user' })
        expect(def.errors.filter((e) => e.includes('Containers'))).toEqual([])
        expect(def.commands.map((c) => c.name).filter((n) => n.startsWith('container-'))).toEqual([])
        expect(await evaluate('[bool](Get-PSDrive Container -ErrorAction Ignore)')).toBe('False')
      } finally {
        await setEnv([`${fake};${sys}`, null, null])
      }
    }, 30000)

    it('loads with docker: the drive, its keys, menu, commands, columns and hotlist entry', async () => {
      const { def } = await reload()
      expect(def.errors.filter((e) => e.includes('Containers'))).toEqual([])
      const containers = { provider: [], path: ['Container:\\Containers'] }
      expect(def.commands.filter((c) => c.name.startsWith('container-')).map((c) => [c.name, c.scope?.path])).toEqual([
        ['container-start', ['Container:\\Containers']],
        ['container-stop', ['Container:\\Containers']],
        ['container-restart', ['Container:\\Containers']],
        ['container-remove-force', ['Container:\\Containers']],
        ['container-logs', ['Container:\\Containers']],
        ['container-shell', ['Container:\\Containers']],
        ['container-pull-again', ['Container:\\Images']],
        ['container-pull', ['Container:\\']],
        ['container-prune', ['Container:\\']],
      ])
      expect(def.keys).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ chord: 'F4', action: 'container-logs', title: 'Logs', scope: containers }),
          expect.objectContaining({ chord: 'Shift+F4', action: 'container-shell', title: 'Shell', scope: containers }),
        ]),
      )
      for (const title of ['Start', 'Stop', 'Restart', 'Logs', 'Shell', 'Remove (force)'])
        expect(def.menu.find((m) => m.title === title && m.scope?.path?.[0] === 'Container:\\Containers')).toMatchObject({ target: 'file' })
      expect(def.hotlist?.find((h) => h.title === 'Containers')).toMatchObject({ path: 'Container:\\', icon: 'package' })

      const root1 = await listWhenReady('Container:\\')
      expect(root1.items.map((e) => [e.n, e.d])).toEqual([
        ['Containers', true],
        ['Images', true],
        ['Volumes', true],
        ['Networks', true],
      ])
      expect(root1.pcDrive).toEqual({ name: 'Container', ops: ['remove', 'rename', 'read'], refresh: 5000 })
      const drives = (await s.request('drives', {})) as DriveInfo[]
      expect(drives.find((d) => d.name === 'Container')).toMatchObject({ provider: 'PcScript', description: 'Docker containers', icon: 'package' })
    }, 60000)

    it('lists containers, images (repositories as folders), volumes and networks', async () => {
      const c = await listWhenReady('Container:\\Containers')
      expect(c.items.map((e) => [e.n, e.d, e.m])).toEqual([
        ['web', false, Date.UTC(2026, 0, 2, 2, 4, 5)],
        ['db', false, Date.UTC(2026, 0, 1)],
      ])
      expect(c.columns?.map((col) => col.name)).toEqual(['State', 'Image'])
      expect(c.items.map((e) => e.c)).toEqual([
        ['running', 'nginx:latest'],
        ['exited', 'postgres:16'],
      ])
      const images = await list('Container:\\Images')
      expect(images.items.map((e) => [e.n, e.d])).toEqual([
        ['nginx', true],
        ['ghcr.io', true],
        ['(untagged)', true],
        ['localhost:5000', true],
      ])
      expect((await list('Container:\\Images\\nginx')).items.map((e) => [e.n, e.d, e.s])).toEqual([
        ['latest', false, 187000000],
        ['@eeeeeeeeeeee', false, 190000000],
      ])
      const app = await list('Container:\\Images\\ghcr.io\\org\\app')
      expect(app.items.map((e) => [e.n, e.s])).toEqual([['1.2', 1500000000]])
      expect(app.columns?.map((col) => col.name)).toEqual(['Id'])
      expect(app.items[0].c).toEqual(['bbbbbbbbbbbb'])
      expect((await list('Container:\\Images\\(untagged)')).items.map((e) => e.n)).toEqual(['@cccccccccccc'])
      // A registry with a port: the ':' stays in the folder's name.
      expect((await list('Container:\\Images\\localhost:5000\\tool')).items.map((e) => e.n)).toEqual(['dev'])
      expect((await list('Container:\\Volumes')).items.map((e) => e.n)).toEqual(['data'])
      expect((await list('Container:\\Networks')).items.map((e) => [e.n, e.m])).toEqual([['bridge', Date.UTC(2026, 0, 2, 2, 4, 5)]])
      expect(await evaluate("(Get-ChildItem Container:\\Containers | ForEach-Object { \"$($_.Name)=$($_.State)\" }) -join ','")).toBe('web=running,db=exited')
      // The format view shows the plugin's table.
      const f = (await s.request('list', { path: 'Container:\\Containers', format: true })) as Listing
      expect(f.format?.columns.map((col) => col.label)).toEqual(['Name', 'State', 'Status', 'Image', 'Ports'])
      expect(f.items[0].f).toEqual(['web', 'running', 'Up 2 hours', 'nginx:latest', '0.0.0.0:8080->80/tcp'])
    }, 60000)

    it('removes and renames through Remove-Item and Rename-Item, and types the menu actions', async () => {
      calls(true)
      await s.request('run', { kind: 'silent', script: 'Remove-Item -LiteralPath Container:\\Containers\\db -Force' })
      await s.request('run', { kind: 'silent', script: 'Remove-Item -LiteralPath Container:\\Images\\nginx\\latest, Container:\\Images\\nginx\\@eeeeeeeeeeee -Force' })
      await s.request('run', { kind: 'silent', script: "Remove-Item -LiteralPath 'Container:\\Images\\localhost:5000\\tool\\dev', Container:\\Volumes\\data, Container:\\Networks\\bridge -Force" })
      await s.request('run', { kind: 'silent', script: 'Rename-Item -LiteralPath Container:\\Containers\\web -NewName api' })
      expect(calls()).toEqual([
        'docker rm db',
        'docker rmi nginx:latest',
        'docker rmi eeeeeeeeeeee',
        'docker rmi localhost:5000/tool:dev',
        'docker volume rm data',
        'docker network rm bridge',
        'docker rename web api',
      ])
      await pastCache()
      expect(await err('Rename-Item -LiteralPath Container:\\Images\\nginx\\latest -NewName x')).toBe('Only containers can be renamed.')
      expect(await err('Remove-Item -LiteralPath Container:\\Images\\nginx -Recurse -Force')).toMatch(/cannot be removed: select containers/)
      calls(true)
      const sel = "@('Container:\\Containers\\web', 'Container:\\Containers\\db', 'Container:\\Images\\nginx\\latest', 'Container:\\Images\\nginx\\@eeeeeeeeeeee')"
      await s.request('run', { kind: 'silent', script: `Invoke-ContainerAction start ${sel}; Invoke-ContainerAction rm-force ${sel}; Invoke-ContainerAction pull ${sel}` })
      expect(calls()).toEqual(['docker start web db', 'docker rm -f web db', 'docker pull nginx:latest'])
    }, 60000)

    it('shows inspect as JSON on F3', async () => {
      calls(true)
      const head = (await s.request('read', { path: 'Container:\\Containers\\web', max: 100000 })) as { text: string; language: string }
      expect(head.language).toBe('json')
      expect(JSON.parse(head.text)).toEqual([{ Id: 'fake', Name: 'web', Kind: 'container' }])
      await s.request('read', { path: 'Container:\\Images\\ghcr.io\\org\\app\\1.2', max: 100000 })
      await s.request('read', { path: 'Container:\\Images\\nginx\\@eeeeeeeeeeee', max: 100000 })
      expect(calls(true).filter((l) => l.includes('inspect'))).toEqual([
        'docker container inspect web',
        'docker image inspect ghcr.io/org/app:1.2',
        'docker image inspect eeeeeeeeeeee',
      ])
    }, 30000)

    it('opens logs and a shell in new tabs', async () => {
      let ev = waitFor(s, 'newSession')
      await s.request('run', { kind: 'silent', script: "Open-ContainerLog 'Container:\\Containers\\web'" })
      expect(await ev).toMatchObject({ command: "docker logs -f --tail 200 'web'", title: 'logs web' })
      ev = waitFor(s, 'newSession')
      await s.request('run', { kind: 'silent', script: "Open-ContainerShell 'Container:\\Containers\\web'" })
      expect(await ev).toMatchObject({ command: "docker exec -it 'web' sh -c 'command -v bash >/dev/null && exec bash || exec sh'", title: 'sh web' })
      const six = [1, 2, 3, 4, 5, 6].map((i) => `'Container:\\Containers\\c${i}'`).join(', ')
      expect(await err(`Open-ContainerLog @(${six})`)).toMatch(/at most 5/)
      expect(await err("Open-ContainerShell 'Container:\\Images\\nginx\\latest'")).toBe('Select containers.')
    }, 30000)

    it('pulls and prunes through dialogs that type the command', async () => {
      const show = async (fn: string): Promise<DialogEvent> => {
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: fn })
        return ev
      }
      let d = await show('Show-ContainerPull')
      expect(d).toMatchObject({ title: 'Pull image (Docker)', ok: 'Pull' })
      await expect(s.request('dialogOk', { dialog: d.id, values: { Image: ' ' } })).rejects.toThrow(/Give an image/)
      await expect(s.request('dialogOk', { dialog: d.id, values: { Image: 'x; rm' } })).rejects.toThrow(/not an image reference/)
      calls(true)
      expect((await s.request('dialogOk', { dialog: d.id, values: { Image: 'nginx:1.27' } }))?.success).toBe(true)
      expect(calls()).toEqual(['docker pull nginx:1.27'])
      d = await show('Show-ContainerPrune')
      expect(d.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['What:choice', 'Volumes:bool'])
      expect((await s.request('dialogOk', { dialog: d.id, values: { What: 'Everything unused (system)', Volumes: true } }))?.success).toBe(true)
      d = await show('Show-ContainerPrune')
      expect((await s.request('dialogOk', { dialog: d.id, values: { What: 'Unused images', Volumes: true } }))?.success).toBe(true)
      expect(calls()).toEqual(['docker system prune --volumes', 'docker image prune -a'])
    }, 60000)

    it('says when the engine is not running, and stops a CLI that hangs', async () => {
      try {
        await pastCache()
        mode('down')
        await expect(list('Container:\\Containers')).rejects.toThrow('Docker is not running: start Docker Desktop (or the Docker service), then Ctrl+R.')
        // The root lists without the engine.
        expect((await list('Container:\\')).items.map((e) => e.n)).toEqual(['Containers', 'Images', 'Volumes', 'Networks'])
        mode('hang')
        await setEnv([`${fake};${sys}`, null, '2'])
        const t0 = Date.now()
        await expect(list('Container:\\Volumes')).rejects.toThrow('docker volume ls did not answer within 2 s: is the engine running?')
        expect(Date.now() - t0).toBeLessThan(10000)
        const left = await evaluate(
          "@(Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object CommandLine -like '*fakeContainerCli.mjs*').Count",
        )
        expect(left).toBe('0')
      } finally {
        mode('')
        await setEnv([`${fake};${sys}`, null, null])
      }
    }, 60000)

    it('reads podman’s output the same way', async () => {
      await setEnv([`${fake};${sys}`, 'podman', null])
      try {
        await reload()
        await pastCache()
        const drives = (await s.request('drives', {})) as DriveInfo[]
        expect(drives.find((d) => d.name === 'Container')).toMatchObject({ description: 'Podman containers' })
        let c: Listing | null = null
        for (let i = 0; i < 100; i++) {
          c = await list('Container:\\Containers').catch(() => null)
          // Wait for the pool that loaded the plugin with podman.
          if (c && calls(true).some((l) => l.startsWith('podman ps'))) break
          c = null
          await new Promise((r) => setTimeout(r, 200))
        }
        expect(c?.items.map((e) => [e.n, e.m, e.c])).toEqual([
          ['web', 1767319445000, ['running', 'docker.io/library/nginx:latest']],
          ['db', 1767225600000, ['exited', 'docker.io/library/postgres:16']],
        ])
        expect(await evaluate("(Get-ChildItem Container:\\Containers | ForEach-Object Ports) -join '|'")).toBe('8080->80/tcp|')
        expect((await list('Container:\\Images\\docker.io\\library\\nginx')).items.map((e) => [e.n, e.s])).toEqual([
          ['latest', 187000000],
          ['1.27', 187000000],
        ])
        expect((await list('Container:\\Images\\(untagged)')).items.map((e) => e.n)).toEqual(['@cccccccccccc'])
        expect((await list('Container:\\Volumes')).items.map((e) => [e.n, e.m])).toEqual([['data', Date.UTC(2026, 0, 2, 2, 4, 5)]])
        expect((await list('Container:\\Networks')).items.map((e) => e.n)).toEqual(['podman'])
        calls(true)
        await s.request('run', { kind: 'silent', script: "Remove-Item -LiteralPath 'Container:\\Images\\docker.io\\library\\nginx\\1.27' -Force" })
        expect(calls()).toEqual(['podman rmi docker.io/library/nginx:1.27'])
        const ev = waitFor(s, 'newSession')
        await s.request('run', { kind: 'silent', script: "Open-ContainerLog 'Container:\\Containers\\web'" })
        expect(await ev).toMatchObject({ command: "podman logs -f --tail 200 'web'" })
      } finally {
        await setEnv([`${fake};${sys}`, null, null])
      }
    }, 60000)
  })

  describe('session options', () => {
    it('no plugins, no errors', async () => {
      const t = new PwshSession({
        bridgeDir,
        cwd: root,
        cols: 100,
        rows: 20,
        shippedPluginsPath: join(root, 'none-shipped'),
        pluginsPath: join(root, 'none-user'),
      })
      const plugins = waitFor(t, 'plugins', 30000)
      const keys = waitFor(t, 'keys', 30000)
      await t.start()
      try {
        expect((await plugins).plugins).toEqual([])
        expect((await keys).def.errors).toEqual([])
      } finally {
        t.dispose()
      }
    }, 40000)

    it('disabledPlugins reach the session', async () => {
      const t = new PwshSession({ bridgeDir, cwd: root, cols: 100, rows: 20, shippedPluginsPath: shippedDir, disabledPlugins: ['Sample', "it's"] })
      const plugins = waitFor(t, 'plugins', 30000)
      await t.start()
      try {
        const list = (await plugins).plugins
        expect(list.find((p) => p.name === 'Sample')?.status).toBe('disabled')
        expect(list.find((p) => p.name === 'Rooted')?.status).toBe('ok')
      } finally {
        t.dispose()
      }
    }, 40000)
  })

  describe('administrator helper', () => {
    it('loads plugins in the admin helper', async () => {
      const before = probeLoads().length
      const r = await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { Get-Command Get-PcSample -ErrorAction Stop | Out-Null; "admin-ok" }' })
      expect(r?.success).toBe(true)
      const added = probeLoads().slice(before).map((l) => Number(l.split(' ')[0]))
      expect(added.some((pid) => pid !== sessionPid)).toBe(true)
      await s.request('run', { kind: 'typed', script: 'Stop-PcAdmin' })
    }, 60000)

    it('a reload that changes the loaded plugins ends the helper; one that does not keeps it', async () => {
      const started = waitFor(s, 'admin', 30000)
      expect((await s.request('run', { kind: 'typed', script: 'Invoke-PcAdmin { 1 }' }))?.success).toBe(true)
      expect((await started).running).toBe(true)
      let ended = false
      const on = (e: BridgeEvent): void => {
        if (e.t === 'admin' && !e.running) ended = true
      }
      s.on('event', on)
      await reload()
      expect(ended).toBe(false)
      const stop = waitFor(s, 'admin')
      await reload(['Probe'])
      expect((await stop).running).toBe(false)
      s.off('event', on)
      await reload()
    }, 60000)
  })

  describe('main session', () => {
    it('loads plugins in the main session after keys.ps1', async () => {
      expect(startupPlugins?.map((p) => [p.name, p.source, p.status])).toEqual([
        ['Broken', 'user', 'ok'],
        ['Probe', 'shipped', 'ok'],
        ['Rooted', 'shipped', 'ok'],
        ['Sample', 'shipped', 'ok'],
      ])
      expect(startupKeys?.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['zip', 'sample']))
      expect(await evaluate('Get-PcSample')).toBe('shipped')
      // A user plugin of the same name replaces the shipped one.
      makePlugin(userDir, 'Sample', {}, ["function Get-PcSample { 'user' }"])
      const { plugins } = await reload()
      expect(plugins.filter((p) => p.name === 'Sample').map((p) => [p.source, p.status])).toEqual([
        ['shipped', 'overridden'],
        ['user', 'ok'],
      ])
      expect(await evaluate('Get-PcSample')).toBe('user')
    }, 30000)

    it('reports plugin errors with file and line, other plugins still load', async () => {
      const errors = startupKeys!.errors.join('\n')
      expect(errors).toContain('plugin Broken (entry.ps1): boom (line 2)')
      expect(errors).toMatch(/plugin Broken \(entry\.ps1\): .*Ctrl\+Banana.* \(line 3\)/)
      expect(startupKeys!.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['afterBoom', 'sample']))
    })

    it('$PcPlugin is set while the entry runs', async () => {
      expect(await evaluate('Get-PcRooted')).toBe(join(shippedDir, 'Rooted'))
      expect(await evaluate('$null -eq $PcPlugin')).toBe('True')
    })
  })

  afterAll(() => s?.dispose())

  describe('discovery', () => {
    it('discovers shipped and user plugins, user overrides by name', async () => {
      const { shipped, user } = fresh()
      makePlugin(shipped, 'Sample', { Version: '1.0.0', Author: 'zemires', Description: 'A sample' })
      makePlugin(shipped, 'Other', {})
      makePlugin(user, 'sample', { Name: 'sample', Version: '2.0.0' })
      const r = await discover(shipped, user)
      expect(r.map((p) => [p.Name, p.Source, p.Status])).toEqual([
        ['Other', 'shipped', 'ok'],
        ['Sample', 'shipped', 'overridden'],
        ['sample', 'user', 'ok'],
      ])
      const u = r.find((p) => p.Source === 'user')!
      expect(u.Version).toBe('2.0.0')
      expect(u.Dir).toBe(join(user, 'sample'))
      expect(u.EntryScript).toBe(join(user, 'sample', 'entry.ps1'))
    })

    it('skips a plugin with a Mark of the Web', async () => {
      const { user } = fresh()
      const d = makePlugin(user, 'Downloaded', {}, ["'hi'"])
      writeFileSync(join(d, 'entry.ps1') + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n')
      const [p] = await discover(null, user)
      expect(p.Status).toBe('skipped')
      expect(p.Message).toContain('Unblock-File')
      expect(p.Message).toContain(d)
    })

    it('skips an incompatible ApiVersion', async () => {
      const { user } = fresh()
      makePlugin(user, 'Future', { ApiVersion: '2.0' })
      const [p] = await discover(null, user)
      expect(p.Status).toBe('skipped')
      expect(p.Message).toBe('needs plugin API 2; this app has 1.')
    })

    it('skips MinAppVersion above the app; dev builds skip the check', async () => {
      const { user } = fresh()
      makePlugin(user, 'New', { MinAppVersion: '9.0.0' })
      expect((await discover(null, user, [], '1.2.0'))[0]).toMatchObject({ Status: 'skipped', Message: 'needs pwshCommander 9.0.0 or later.' })
      expect((await discover(null, user, [], '0.0.0-dev'))[0].Status).toBe('ok')
      expect((await discover(null, user, [], ''))[0].Status).toBe('ok')
      expect((await discover(null, user, [], '9.1.0-beta.1'))[0].Status).toBe('ok')
    })

    it('skips bad manifests, ignores folders without one', async () => {
      const { user } = fresh()
      mkdirSync(join(user, 'NoManifest'), { recursive: true })
      const broken = join(user, 'Broken')
      mkdirSync(broken)
      writeFileSync(join(broken, 'plugin.psd1'), '@{ Name = ')
      makePlugin(user, 'NoEntry', { EntryScript: 'missing.ps1' })
      makePlugin(user, 'BadName', { Name: "bad name'" })
      makePlugin(user, 'NoApi', { ApiVersion: '' })
      const r = await discover(null, user)
      expect(r.map((p) => p.Dir).sort()).toEqual(['BadName', 'Broken', 'NoApi', 'NoEntry'].map((f) => join(user, f)))
      for (const p of r) expect(p.Status).toBe('skipped')
      const by = (f: string): Discovered => r.find((p) => p.Dir === join(user, f))!
      expect(by('Broken').Message).toMatch(/plugin\.psd1/)
      expect(by('NoEntry').Message).toMatch(/missing\.ps1/)
      expect(by('BadName').Message).toMatch(/Name/)
      expect(by('NoApi').Message).toMatch(/ApiVersion/)
    })

    it('marks disabled plugins, case-insensitive', async () => {
      const { shipped } = fresh()
      makePlugin(shipped, 'Other', {})
      makePlugin(shipped, 'Kept', {})
      const r = await discover(shipped, null, ['OTHER'])
      expect(r.map((p) => [p.Name, p.Status])).toEqual([
        ['Kept', 'ok'],
        ['Other', 'disabled'],
      ])
    })

    it('a junction loop or link inside a plugin folder does not break discovery', async () => {
      const { user } = fresh()
      const d = makePlugin(user, 'Linked', {})
      symlinkSync(d, join(d, 'loop'), 'junction')
      makePlugin(user, 'Neighbour', {})
      const r = await discover(null, user)
      expect(r.map((p) => [p.Name, p.Status])).toEqual([
        ['Linked', 'ok'],
        ['Neighbour', 'ok'],
      ])
    })

    it('missing folders give no plugins', async () => {
      expect(await discover(join(root, 'nope1'), join(root, 'nope2'))).toEqual([])
    })
  })
})

/**
 * Builds the PcMem test provider and content store (tests/fixtures/PcMem, against the bridge project) and copies
 * PcMem.dll to <dir>. The build output stays in the fixture's bin folder, so later runs are incremental.
 */
function buildMemStore(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const project = resolve(__dirname, 'fixtures/PcMem/PcMem.csproj')
  execFileSync('dotnet', ['build', project, '-c', 'Release', '--nologo', '-v', 'q'], { stdio: 'pipe' })
  const out = join(dir, 'PcMem.dll')
  cpSync(resolve(__dirname, 'fixtures/PcMem/bin/Release/net8.0-windows/PcMem.dll'), out)
  return out
}

// Binary modules of a plugin (manifest key Modules, API 1.2): a provider the session and the pool know.
describe('plugin modules', () => {
  let s: PwshSession
  let root: string
  let shipped: string
  let user: string
  let n = 0

  function writePlugin(parent: string, name: string, manifestExtra: string, module?: string): string {
    const d = join(parent, name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'plugin.psd1'), `@{\r\n  Name = ${q(name)}\r\n  Version = '1.0.0'\r\n  ApiVersion = '1.2'\r\n  EntryScript = 'entry.ps1'\r\n${manifestExtra}\r\n}\r\n`)
    writeFileSync(join(d, 'entry.ps1'), '')
    if (module) cpSync(module, join(d, 'PcMem.dll'))
    return d
  }

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  async function reload(disabled: string[] = []): Promise<PluginInfo[]> {
    const plugins = waitFor(s, 'plugins')
    await s.request('run', { kind: 'silent', script: `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys` })
    return (await plugins).plugins
  }

  let startup: PluginInfo[] = []
  let memDir = ''

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-modules-')))
    shipped = join(root, 'shipped')
    user = join(root, 'user')
    mkdirSync(shipped, { recursive: true })
    const dll = buildMemStore(join(root, 'build'))
    memDir = writePlugin(user, 'Mem', "  Modules = @('PcMem.dll')", dll)
    writePlugin(user, 'NoModule', "  Modules = @('PcMem.dll')")
    const blocked = writePlugin(user, 'Blocked', "  Modules = @('PcMem.dll')", dll)
    writeFileSync(`${join(blocked, 'PcMem.dll')}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: shipped, pluginsPath: user })
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'plugins' && startup.length === 0) startup = e.plugins
    })
    const hello = waitFor(s, 'hello', 30000)
    const plugins = waitFor(s, 'plugins', 30000)
    await s.start()
    await hello
    await plugins
  }, 60000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // the compiled dll stays loaded in pwsh until it exits
    }
  })

  it('imports a plugin module in the session and the pool', async () => {
    const r = await s.request('run', { kind: 'typed', script: 'Get-PSProvider PcMem -ErrorAction Stop | Out-Null' })
    expect(r?.success).toBe(true)
    const listing = (await s.request('list', { path: 'Mem:\\' })) as Listing
    expect(listing.items.map((i) => i.n)).toEqual(expect.arrayContaining(['docs', 'hello.txt']))
  }, 30000)

  it('skips a plugin whose module is missing', () => {
    const p = startup.find((x) => x.name === 'NoModule')
    expect(p?.status).toBe('skipped')
    expect(p?.message).toContain('Module PcMem.dll not found')
  })

  it('skips a module with a Mark of the Web', () => {
    const p = startup.find((x) => x.name === 'Blocked')
    expect(p?.status).toBe('skipped')
    expect(p?.message).toContain('Unblock-File')
  })

  it('Test-PcPlugin reports providers', async () => {
    const json = await evaluate(`(Test-PcPlugin ${q(memDir)} 3>$null).Providers | ConvertTo-Json -Compress`)
    expect(JSON.parse(json)).toContain('PcMem')
  }, 30000)

  it('removes the drive of a disabled module plugin and brings it back', async () => {
    const probe = "try { Get-PSDrive Mem -ErrorAction Stop | Out-Null; 'yes' } catch { 'no' }"
    // Its content store goes too: jobs import only the modules of stores still registered.
    const store = "'{0}|{1}' -f [PwshCommander.Bridge.PcContentStores]::TryGet('PcMem', [ref]$null), @([PwshCommander.Bridge.PcContentStores]::ModulePaths).Count"
    expect(await evaluate(probe)).toBe('yes')
    expect(await evaluate(store)).toBe('True|1')
    await reload(['Mem'])
    expect(await evaluate(probe)).toBe('no')
    expect(await evaluate(store)).toBe('False|0')
    const drives = (await s.request('drives', {})) as { name: string }[]
    expect(drives.some((d) => d.name === 'Mem')).toBe(false)
    await reload([])
    expect(await evaluate(probe)).toBe('yes')
    expect(await evaluate(store)).toBe('True|1')
  }, 40000)
})

// Content stores (API 1.2): Copy-PcItem/Move-PcItem between disk and a provider that registered an IPcContentStore
// (the PcMem fixture, drive Mem:), and within one store.
describe('content stores', () => {
  let s: PwshSession
  let root: string
  let n = 0
  const mem = '[PcMemTest.PcMemStore]'
  const p = (...parts: string[]): string => join(root, 'disk', ...parts)
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  /** Writes files (relative path → content) below the disk folder. */
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      mkdirSync(dirname(p(rel)), { recursive: true })
      writeFileSync(p(rel), content)
    }
  }

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }
  const memText = (path: string): Promise<string> => evaluate(`${mem}::Text(${q(path)})`)

  /** Answers each overwrite question with answer; returns the questions. */
  async function answering<T>(answer: OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: Extract<BridgeEvent, { t: 'overwrite' }>[] }> {
    const asked: Extract<BridgeEvent, { t: 'overwrite' }>[] = []
    const on = (e: BridgeEvent): void => {
      if (e.t !== 'overwrite') return
      asked.push(e)
      void s.request('overwrite', { ask: e.ask, answer })
    }
    s.on('event', on)
    try {
      return { result: await run(), asked }
    } finally {
      s.off('event', on)
    }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-stores-')))
    const user = join(root, 'user')
    const plugin = join(user, 'Mem')
    mkdirSync(plugin, { recursive: true })
    buildMemStore(plugin)
    writeFileSync(join(plugin, 'plugin.psd1'), "@{\r\n  Name = 'Mem'\r\n  Version = '1.0.0'\r\n  ApiVersion = '1.2'\r\n  EntryScript = 'entry.ps1'\r\n  Modules = @('PcMem.dll')\r\n}\r\n")
    writeFileSync(join(plugin, 'entry.ps1'), '')
    mkdirSync(join(root, 'shipped'))
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30, shippedPluginsPath: join(root, 'shipped'), pluginsPath: user })
    const hello = waitFor(s, 'hello', 30000)
    const plugins = waitFor(s, 'plugins', 30000)
    await s.start()
    await hello
    await plugins
  }, 120000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // the fixture dll stays loaded in pwsh until it exits
    }
  })

  it('copies a folder tree from disk into a store', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    await evaluate(`${mem}::Folder('in'); ${mem}::WriteDelayMs = 400`)
    const bars: ProgressBar[] = []
    const on = (e: BridgeEvent): void => void (e.t === 'progress' && bars.push(...e.bars))
    s.on('event', on)
    const r = await typed(`Copy-PcItem -LiteralPath ${q(p('tree'))} -Destination Mem:\\in`).finally(() => s.off('event', on))
    await evaluate(`${mem}::WriteDelayMs = 0`)
    expect(r?.success).toBe(true)
    expect(await memText('in\\tree\\a.txt')).toBe('alpha')
    expect(await memText('in\\tree\\sub\\b.txt')).toBe('beta')
    expect(bars.some((b) => b.activity === 'Copying')).toBe(true)
  }, 30000)

  it('copies the whole of a file that grew after planning', async () => {
    files({ 'grow/a.txt': 'first', 'grow/b.txt': 'short' })
    await evaluate(`${mem}::Folder('gr'); ${mem}::WriteDelayMs = 400`)
    let grown = false
    // The first progress comes as a.txt is copied (slowly): the walk is done, b.txt's planned size is 5.
    const on = (e: BridgeEvent): void => {
      if (grown || e.t !== 'progress' || !e.bars.some((b) => b.activity === 'Copying')) return
      grown = true
      appendFileSync(p('grow', 'b.txt'), ' and longer')
    }
    s.on('event', on)
    const r = await typed(`Copy-PcItem -LiteralPath ${q(p('grow'))} -Destination Mem:\\gr`).finally(() => s.off('event', on))
    await evaluate(`${mem}::WriteDelayMs = 0`)
    expect(r?.success).toBe(true)
    expect(grown).toBe(true)
    expect(await memText('gr\\grow\\b.txt')).toBe('short and longer')
    expect(await evaluate(`${mem}::Length('gr\\grow\\b.txt')`)).toBe('16')
  }, 30000)

  it('a failed overwrite on disk keeps the old file, and a failed new file leaves nothing', async () => {
    files({ 'brk/broken.bin': 'original' })
    await evaluate(`${mem}::Put('brk\\broken.bin', 'replacement')`)
    const msg = await evaluate(
      `Copy-PcItem -LiteralPath Mem:\\brk\\broken.bin -Destination ${q(p('brk'))} -Force -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message`,
    )
    expect(msg).toContain('Mem read failed midway')
    expect(readFileSync(p('brk', 'broken.bin'), 'utf8')).toBe('original')
    expect(readdirSync(p('brk'))).toEqual(['broken.bin'])
    mkdirSync(p('brk2'), { recursive: true })
    await evaluate(`Copy-PcItem -LiteralPath Mem:\\brk\\broken.bin -Destination ${q(p('brk2'))} -ErrorAction SilentlyContinue`)
    expect(readdirSync(p('brk2'))).toEqual([])
  }, 20000)

  it('copies from a store to disk and sets the time', async () => {
    await evaluate(`${mem}::Put('out\\t.txt', 'timed', [datetime]::new(2021, 2, 3, 4, 5, 6, [DateTimeKind]::Utc))`)
    mkdirSync(p('out'), { recursive: true })
    const r = await typed(`Copy-PcItem -LiteralPath Mem:\\out\\t.txt -Destination ${q(p('out'))}`)
    expect(r?.success).toBe(true)
    expect(readFileSync(p('out', 't.txt'), 'utf8')).toBe('timed')
    expect(statSync(p('out', 't.txt')).mtime.toISOString()).toBe('2021-02-03T04:05:06.000Z')
    // A file from a store gets the Internet zone's Mark of the Web, without the source's URL.
    expect(readFileSync(p('out', 't.txt') + ':Zone.Identifier', 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
  }, 20000)

  it('asks before overwriting a store file', async () => {
    files({ 'ow/a.txt': 'newer' })
    await evaluate(`${mem}::Put('ow\\a.txt', 'old')`)
    const cmd = `Copy-PcItem -LiteralPath ${q(p('ow', 'a.txt'))} -Destination Mem:\\ow`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([['Mem:\\ow\\a.txt', 5, 3]])
    expect(await memText('ow\\a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(await memText('ow\\a.txt')).toBe('newer')
  }, 20000)

  it('moves from disk into a store and removes only what was copied', async () => {
    files({ 'm/src/a.txt': 'new', 'm/src/b.txt': 'new', 'm/src/sub/c.txt': 'new' })
    await evaluate(`${mem}::Put('mv\\src\\a.txt', 'old')`)
    const { result, asked } = await answering('skip', () => typed(`Move-PcItem -LiteralPath ${q(p('m', 'src'))} -Destination Mem:\\mv`))
    expect(result?.success).toBe(true)
    expect(asked.map((e) => e.target)).toEqual(['Mem:\\mv\\src\\a.txt'])
    expect(await memText('mv\\src\\a.txt')).toBe('old')
    expect(await memText('mv\\src\\b.txt')).toBe('new')
    expect(await memText('mv\\src\\sub\\c.txt')).toBe('new')
    expect(existsSync(p('m', 'src', 'a.txt'))).toBe(true)
    expect(existsSync(p('m', 'src', 'b.txt'))).toBe(false)
    expect(existsSync(p('m', 'src', 'sub'))).toBe(false)
  }, 20000)

  it('moves from a store to disk', async () => {
    await evaluate(`${mem}::Put('gone\\x.txt', 'x')`)
    const r = await typed(`Move-PcItem -LiteralPath Mem:\\gone -Destination ${q(p('back'))}`)
    expect(r?.success).toBe(true)
    expect(readFileSync(p('back', 'x.txt'), 'utf8')).toBe('x')
    expect(await evaluate(`${mem}::Exists('gone')`)).toBe('False')
  }, 20000)

  it('copies within one store with TryCopyWithin', async () => {
    const before = Number(await evaluate(`${mem}::CopiesWithin`))
    const r = await typed('Copy-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\copy')
    expect(r?.success).toBe(true)
    expect(Number(await evaluate(`${mem}::CopiesWithin`))).toBe(before + 1)
    expect(await evaluate(`${mem}::Exists('copy\\a.txt')`)).toBe('True')
  }, 20000)

  it('refuses a store folder into itself', async () => {
    const msg = await evaluate("Copy-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\docs\\inner -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(msg).toContain('Cannot copy a folder into itself')
  }, 20000)

  it('refuses a case-only move within a case-insensitive store instead of losing the item', async () => {
    const folder = await evaluate("Move-PcItem -LiteralPath Mem:\\docs -Destination Mem:\\DOCS -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(folder).toContain('Cannot move a folder into itself')
    expect(await evaluate(`${mem}::Exists('docs\\a.txt')`)).toBe('True')
    expect(await evaluate(`${mem}::Exists('docs\\docs')`)).toBe('False')
    const file = await evaluate("Move-PcItem -LiteralPath Mem:\\hello.txt -Destination Mem:\\HELLO.txt -Force -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(file).toContain('Source and destination are the same')
    expect(await memText('hello.txt')).toBe('Hi')
  }, 20000)

  it('still refuses providers without a store', async () => {
    const msg = await evaluate("Copy-PcItem -LiteralPath Env:\\PATH -Destination Mem:\\ -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message")
    expect(msg).toContain('works on files and folders')
  }, 20000)

  it('lists a store folder with content: true', async () => {
    await evaluate(`${mem}::Put('in\\a.txt', 'abc')`)
    const l = (await s.request('list', { path: 'Mem:\\in' })) as Listing
    expect(l.provider).toBe('PcMem')
    expect(l.content).toBe(true)
    expect(l.items.map((i) => i.n)).toContain('a.txt')
    const disk = (await s.request('list', { path: root })) as Listing
    expect(disk.content).toBeFalsy()
  }, 20000)

  it('a failing store listing is an error', async () => {
    await expect(s.request('list', { path: 'Mem:\\fail' })).rejects.toThrow('Mem listing failed: boom')
  }, 20000)

  it('drives include store drives', async () => {
    const drives = (await s.request('drives', {})) as { name: string; provider: string; icon?: string | null }[]
    expect(drives.find((d) => d.name === 'Mem')?.provider).toBe('PcMem')
  }, 20000)

  it('reads the head of a store file', async () => {
    await evaluate(`${mem}::Put('rd\\f.txt', 'hello store')`)
    const r = (await s.request('read', { path: 'Mem:\\rd\\f.txt', max: 1000 })) as { path: string; text: string; truncated: boolean; size: number }
    expect(r.text).toBe('hello store')
    expect(r.truncated).toBe(false)
    expect(r.path).toBe('Mem:\\rd\\f.txt')
    const cut = (await s.request('read', { path: 'Mem:\\rd\\f.txt', max: 5 })) as { text: string; truncated: boolean }
    expect(cut.text).toBe('hello')
    expect(cut.truncated).toBe(true)
  }, 20000)

  it('media of a store file is a downloaded local copy, cached by size', async () => {
    await evaluate(`${mem}::Put('md\\pic.png', 'png bytes')`)
    const a = (await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path
    expect(a).toMatch(/pwshCommander\\view\\[0-9A-F]{16}\\pic\.png$/)
    expect(readFileSync(a, 'utf8')).toBe('png bytes')
    expect((await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path).toBe(a)
    await evaluate(`${mem}::Put('md\\pic.png', 'other png bytes')`)
    const b = (await s.request('media', { path: 'Mem:\\md\\pic.png', decode: false })).path
    expect(b).not.toBe(a)
    expect(readFileSync(b, 'utf8')).toBe('other png bytes')
    await expect(s.request('media', { path: 'Mem:\\md', decode: false })).rejects.toThrow(/Not a file/)
  }, 20000)

  it('dirSize of a store folder equals the store’s FolderSize', async () => {
    await evaluate(`${mem}::Put('sz\\a.txt', '12345'); ${mem}::Put('sz\\sub\\b.txt', '123')`)
    const r = (await s.request('dirSize', { path: 'Mem:\\sz' })) as { size: number }
    expect(r.size).toBe(8)
  }, 20000)

  it('Start-PcJob Copy from a store to disk', async () => {
    await evaluate(`${mem}::Put('jb\\j.txt', 'job bytes')`)
    mkdirSync(p('jobout'), { recursive: true })
    const done = new Promise<{ state: string; errors: number }>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('job timeout')), 25000)
      const on = (e: BridgeEvent): void => {
        const j = e.t === 'jobs' ? e.jobs.find((x) => x.name.startsWith('Copy j.txt') && !['Running', 'NotStarted'].includes(x.state)) : undefined
        if (!j) return
        clearTimeout(timer)
        s.off('event', on)
        res(j)
      }
      s.on('event', on)
    })
    const r = await typed(`Start-PcJob Copy Mem:\\jb\\j.txt ${q(p('jobout'))}`)
    expect(r?.success).toBe(true)
    const j = await done
    expect(j.state).toBe('Completed')
    expect(j.errors).toBe(0)
    expect(readFileSync(p('jobout', 'j.txt'), 'utf8')).toBe('job bytes')
  }, 40000)
})

// The shipped Azure plugin (resources/plugins/Azure, built by pnpm bridge) against the loopback fake of ARM and the
// Blob service (fixtures/fakeAzure.ts), with the test token.
describe('azure', () => {
  let s: PwshSession
  let fake: Awaited<ReturnType<typeof startFakeAzure>>
  let root: string
  let n = 0
  const acct = 'Az:\\contoso.com\\Sub A\\acct'
  const c1 = `${acct}\\c1`
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const names = (l: Listing): [string, boolean][] => l.items.map((i): [string, boolean] => [i.n, i.d]).sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1))

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-azure-')))
    fake = await startFakeAzure()
    fake.state.put('acct', 'c1', 'dir/x.txt', 'x')
    fake.state.put('acct', 'c1', 'f.txt', 'hello')
    fake.state.put('acct', 'c1', 'a[1].txt', 'w')
    // Containers exist before the first listing: a listing under 5 s old answers whether a path exists.
    fake.state.put('acct', 'same', 'a', 'blob')
    fake.state.put('acct', 'same', 'a/x', 'below')
    for (let i = 1; i <= 5; i++) fake.state.put('acct', 'many', `b${i}.txt`, String(i))
    for (const c of ['up', 'job', 'ow', 'mv', 'del', 'f7', 'empty', 'ren', 'rd', 'size', 'odd', 'pm', 'skip']) fake.state.container('acct', c)
    fake.state.container('hns', 'h1')
    const saved = { arm: process.env.PWSHCMD_AZURE_ARM_URL, token: process.env.PWSHCMD_AZURE_TEST_TOKEN }
    process.env.PWSHCMD_AZURE_ARM_URL = `${fake.url}/arm/`
    process.env.PWSHCMD_AZURE_TEST_TOKEN = TEST_TOKEN
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
      const hello = waitFor(s, 'hello', 30000)
      const plugins = waitFor(s, 'plugins', 30000)
      await s.start()
      await hello
      await plugins
    } finally {
      for (const [k, v] of [['PWSHCMD_AZURE_ARM_URL', saved.arm], ['PWSHCMD_AZURE_TEST_TOKEN', saved.token]] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }, 120000)

  afterAll(async () => {
    s?.dispose()
    await fake?.close()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // pwsh may still hold its folder
    }
  })

  it('lists every level', async () => {
    const top = await s.request('list', { path: 'Az:\\' })
    expect(top).toMatchObject({ provider: 'Azure', path: 'Az:\\', parent: null })
    expect(names(top)).toEqual([['contoso.com', true]])
    expect(names(await s.request('list', { path: 'Az:\\contoso.com' }))).toEqual([['Sub A', true]])
    expect(names(await s.request('list', { path: 'Az:\\contoso.com\\Sub A' }))).toEqual([
      ['acct', true],
      ['hns', true],
    ])
    expect(names(await s.request('list', { path: acct })).filter(([n]) => ['c1', 'many', 'same'].includes(n))).toEqual([
      ['c1', true],
      ['many', true],
      ['same', true],
    ])
    expect((await s.request('list', { path: 'Az:\\contoso.com' })).parent).toBe('Az:\\')
    // Tenant and subscription by id, with forward slashes.
    const byId = `Az://${TENANT.tenantId}/${SUBSCRIPTION.subscriptionId}/acct`
    expect(names(await s.request('list', { path: byId })).filter(([n]) => n === 'c1')).toEqual([['c1', true]])
    const l = await s.request('list', { path: c1 })
    expect(l).toMatchObject({ provider: 'Azure', path: c1, parent: acct })
    expect(names(l)).toEqual([
      ['a[1].txt', false],
      ['dir', true],
      ['f.txt', false],
    ])
    const f = l.items.find((i) => i.n === 'f.txt')!
    expect(f.s).toBe(5)
    expect(Math.abs(f.m - Date.now())).toBeLessThan(10 * 60_000)
  }, 30000)

  it('cd and gci in the terminal', async () => {
    expect((await typed(`cd ${q(c1)}`))?.success).toBe(true)
    try {
      expect(await evaluate('(Get-Location).Path')).toBe(c1)
      expect(await evaluate("(gci).Name -join ','")).toBe('dir,a[1].txt,f.txt')
      expect(await evaluate("(gci dir).Name -join ','")).toBe('x.txt')
      expect(await evaluate("(gci -LiteralPath f.txt).Length")).toBe('5')
    } finally {
      await typed(`cd ${q(root)}`)
    }
  }, 30000)

  it('lists and gets an item with wildcard characters', async () => {
    expect((await s.request('list', { path: c1 })).items.some((i) => i.n === 'a[1].txt' && !i.d)).toBe(true)
    expect(await evaluate(`(Get-Item -LiteralPath ${q(`${c1}\\a[1].txt`)}).Name`)).toBe('a[1].txt')
    expect(await evaluate(`Test-Path -LiteralPath ${q(`${c1}\\a[1].txt`)}`)).toBe('True')
    expect(await evaluate(`Test-Path -LiteralPath ${q(`${c1}\\nope.txt`)}`)).toBe('False')
  }, 30000)

  it('shows a blob and a folder of the same name', async () => {
    expect(names(await s.request('list', { path: `${acct}\\same` }))).toEqual([
      ['a', false],
      ['a', true],
    ])
    expect(names(await s.request('list', { path: `${acct}\\same\\a` }))).toEqual([['x', false]])
  }, 30000)

  it('pages large folders', async () => {
    fake.state.maxResults = 2
    try {
      const before = fake.state.requests.length
      const l = await s.request('list', { path: `${acct}\\many` })
      expect(l.items.map((i) => i.n).sort()).toEqual(['b1.txt', 'b2.txt', 'b3.txt', 'b4.txt', 'b5.txt'])
      expect(fake.state.requests.slice(before).filter((r) => r.url.includes('/many?') && r.url.includes('marker=')).length).toBeGreaterThanOrEqual(2)
    } finally {
      fake.state.maxResults = 5000
    }
  }, 30000)

  it('explains a missing data role', async () => {
    fake.state.failNext(403, 'AuthorizationPermissionMismatch')
    await expect(s.request('list', { path: c1 })).rejects.toThrow(/Storage Blob Data Reader/)
    // The next listing works again.
    expect((await s.request('list', { path: c1 })).items.length).toBeGreaterThan(0)
  }, 30000)

  it('gets a new token after a 401 and lists', async () => {
    const before = fake.state.requests.length
    fake.state.unauthorizedOnce()
    expect(names(await s.request('list', { path: `${acct}\\many` })).length).toBe(5)
    // The refused request (the first after unauthorizedOnce) was sent again.
    const [refused, retried] = fake.state.requests.slice(before, before + 2)
    expect(retried).toEqual(refused)
  }, 30000)

  it('shows the format view of Azure items', async () => {
    const l = await s.request('list', { path: c1, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind', 'Length', 'LastWriteTime', 'Location', 'Sku', 'AccessTier', 'ContentType'])
    const f = l.items.findIndex((i) => i.n === 'f.txt')
    expect(l.items[f].f?.slice(0, 3)).toEqual(['f.txt', 'Blob', '5'])
  }, 30000)

  it('the Azure drive is in the drive list', async () => {
    const drives = (await s.request('drives', {})) as DriveInfo[]
    expect(drives.find((d) => d.name === 'Az')).toMatchObject({ provider: 'Azure', path: 'Az:\\', description: 'Azure Blob Storage' })
  }, 30000)

  // ---- changes through the content store (Copy-PcItem/Move-PcItem, jobs, the provider's item cmdlets)

  const disk = (...parts: string[]): string => join(root, 'disk', ...parts)
  /** Writes files (relative path → content) below the disk folder; a path ending in / is an empty folder. */
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      if (rel.endsWith('/')) {
        mkdirSync(disk(rel), { recursive: true })
        continue
      }
      mkdirSync(dirname(disk(rel)), { recursive: true })
      writeFileSync(disk(rel), content)
    }
  }
  const blob = (container: string, name: string, account = 'acct'): string | undefined =>
    fake.state.accounts.get(account)?.get(container)?.get(name)?.data.toString('utf8')
  const blobNames = (container: string, account = 'acct'): string[] => [...(fake.state.accounts.get(account)?.get(container)?.keys() ?? [])].sort()

  async function answering<T>(answer: OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: Extract<BridgeEvent, { t: 'overwrite' }>[] }> {
    const asked: Extract<BridgeEvent, { t: 'overwrite' }>[] = []
    const on = (e: BridgeEvent): void => {
      if (e.t !== 'overwrite') return
      asked.push(e)
      void s.request('overwrite', { ask: e.ask, answer })
    }
    s.on('event', on)
    try {
      return { result: await run(), asked }
    } finally {
      s.off('event', on)
    }
  }

  it('copies a folder from disk into a container and back', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('tree'))} -Destination ${q(`${acct}\\up`)}`))?.success).toBe(true)
    expect(blob('up', 'tree/a.txt')).toBe('alpha')
    expect(blob('up', 'tree/sub/b.txt')).toBe('beta')
    expect(fake.state.accounts.get('acct')!.get('up')!.get('tree/a.txt')!.contentType).toBe('text/plain')
    mkdirSync(disk('back'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${acct}\\up\\tree`)} -Destination ${q(disk('back'))}`))?.success).toBe(true)
    expect(readFileSync(disk('back', 'tree', 'a.txt'), 'utf8')).toBe('alpha')
    expect(readFileSync(disk('back', 'tree', 'sub', 'b.txt'), 'utf8')).toBe('beta')
  }, 30000)

  it('copies as a job', async () => {
    files({ 'jobs/j.txt': 'job bytes' })
    const done = new Promise<{ state: string; errors: number }>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('job timeout')), 25000)
      const on = (e: BridgeEvent): void => {
        const j = e.t === 'jobs' ? e.jobs.find((x) => x.name.startsWith('Copy j.txt') && !['Running', 'NotStarted'].includes(x.state)) : undefined
        if (!j) return
        clearTimeout(timer)
        s.off('event', on)
        res(j)
      }
      s.on('event', on)
    })
    expect((await typed(`Start-PcJob Copy ${q(disk('jobs', 'j.txt'))} ${q(`${acct}\\job`)}`))?.success).toBe(true)
    const j = await done
    expect(j).toMatchObject({ state: 'Completed', errors: 0 })
    expect(blob('job', 'j.txt')).toBe('job bytes')
  }, 40000)

  it('asks before overwriting a blob', async () => {
    files({ 'ow/a.txt': 'newer' })
    fake.state.put('acct', 'ow', 'a.txt', 'old')
    const cmd = `Copy-PcItem -LiteralPath ${q(disk('ow', 'a.txt'))} -Destination ${q(`${acct}\\ow`)}`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([[`${acct}\\ow\\a.txt`, 5, 3]])
    expect(blob('ow', 'a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(blob('ow', 'a.txt')).toBe('newer')
  }, 30000)

  it('moves a file from disk into Azure', async () => {
    files({ 'mv/m.txt': 'moved' })
    expect((await typed(`Move-PcItem -LiteralPath ${q(disk('mv', 'm.txt'))} -Destination ${q(`${acct}\\mv`)}`))?.success).toBe(true)
    expect(blob('mv', 'm.txt')).toBe('moved')
    expect(existsSync(disk('mv', 'm.txt'))).toBe(false)
  }, 30000)

  it('deletes a folder', async () => {
    fake.state.put('acct', 'del', 'd/a.txt', 'a')
    fake.state.put('acct', 'del', 'd/e/b.txt', 'b')
    fake.state.put('acct', 'del', 'keep.txt', 'k')
    expect((await typed(`Remove-Item -LiteralPath ${q(`${acct}\\del\\d`)} -Recurse -Force`))?.success).toBe(true)
    expect(blobNames('del')).toEqual(['keep.txt'])
    expect(names(await s.request('list', { path: `${acct}\\del` }))).toEqual([['keep.txt', false]])
  }, 30000)

  it('F7 makes a virtual folder that a copy then fills', async () => {
    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${acct}\\f7\\v`)} | Out-Null`))?.success).toBe(true)
    expect(blobNames('f7')).toEqual([])
    expect(names(await s.request('list', { path: `${acct}\\f7` }))).toEqual([['v', true]])
    files({ 'f7/x.txt': 'filled' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('f7', 'x.txt'))} -Destination ${q(`${acct}\\f7\\v`)}`))?.success).toBe(true)
    expect(blob('f7', 'v/x.txt')).toBe('filled')
    expect(names(await s.request('list', { path: `${acct}\\f7\\v` }))).toEqual([['x.txt', false]])
  }, 30000)

  it('F7 on an HNS account makes a directory', async () => {
    const h1 = 'Az:\\contoso.com\\Sub A\\hns\\h1'
    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${h1}\\dir`)} | Out-Null`))?.success).toBe(true)
    const marker = fake.state.accounts.get('hns')!.get('h1')!.get('dir')!
    expect(marker.data.length).toBe(0)
    expect(marker.metadata.hdi_isfolder).toBe('true')
    expect(names(await s.request('list', { path: h1 }))).toEqual([['dir', true]])
  }, 30000)

  it('empty folder copied into a flat account warns', async () => {
    files({ 'e/full/x.txt': 'x', 'e/empty/': '' })
    const warned = await evaluate(`Copy-PcItem -LiteralPath ${q(disk('e'))} -Destination ${q(`${acct}\\empty`)} -WarningVariable w 3>$null; $w -join '|'`)
    expect(warned).toBe(`empty folders are not kept by Blob Storage: ${acct}\\empty\\e\\empty`)
    expect(blobNames('empty')).toEqual(['e/full/x.txt'])
    // A move leaves the folder that was not kept on disk.
    files({ 'm2/full/y.txt': 'y', 'm2/empty/': '' })
    await evaluate(`Move-PcItem -LiteralPath ${q(disk('m2'))} -Destination ${q(`${acct}\\empty`)} 3>$null`)
    expect(blob('empty', 'm2/full/y.txt')).toBe('y')
    expect(existsSync(disk('m2', 'full', 'y.txt'))).toBe(false)
    expect(existsSync(disk('m2', 'empty'))).toBe(true)
  }, 30000)

  it('a partial move out of Azure keeps a blob named like a folder', async () => {
    // Blob a/sub next to folder a/sub/: the walk copies the folder; the blob cannot land on disk (a folder is there).
    fake.state.put('acct', 'pm', 'a/sub', 'blob of the folder’s name')
    fake.state.put('acct', 'pm', 'a/sub/x.txt', 'x')
    fake.state.put('acct', 'pm', 'a/y.txt', 'remote')
    files({ 'pmout/a/y.txt': 'local' })
    await answering('skip', () => evaluate(`Move-PcItem -LiteralPath ${q(`${acct}\\pm\\a`)} -Destination ${q(disk('pmout'))} -ErrorAction SilentlyContinue`))
    expect(readFileSync(disk('pmout', 'a', 'sub', 'x.txt'), 'utf8')).toBe('x')
    expect(blobNames('pm')).toEqual(['a/sub', 'a/y.txt'])
    expect(blob('pm', 'a/sub')).toBe('blob of the folder’s name')
  }, 30000)

  it('a move out of Azure refuses a folder with names it cannot address and deletes nothing', async () => {
    // "f//x" has an empty segment: no Az: path reaches it, so the walk cannot copy it.
    fake.state.put('acct', 'skip', 'f//x', 'unreachable')
    fake.state.put('acct', 'skip', 'f/a.txt', 'a')
    mkdirSync(disk('skipout'), { recursive: true })
    const msg = await evaluate(
      `Move-PcItem -LiteralPath ${q(`${acct}\\skip\\f`)} -Destination ${q(disk('skipout'))} -ErrorAction SilentlyContinue -ErrorVariable e; $e[0].Exception.Message`,
    )
    expect(msg).toContain('cannot address and cannot be copied')
    expect(msg).not.toContain('http')
    expect(blobNames('skip')).toEqual(['f//x', 'f/a.txt'])
  }, 30000)

  it('renames a blob', async () => {
    fake.state.put('acct', 'ren', 'old.txt', 'r')
    fake.state.put('acct', 'ren', 'd/x.txt', 'x')
    const before = fake.state.requests.length
    expect((await typed(`Rename-Item -LiteralPath ${q(`${acct}\\ren\\old.txt`)} -NewName new.txt`))?.success).toBe(true)
    expect((await typed(`Rename-Item -LiteralPath ${q(`${acct}\\ren\\d`)} -NewName e`))?.success).toBe(true)
    expect(blobNames('ren')).toEqual(['e/x.txt', 'new.txt'])
    expect(blob('ren', 'new.txt')).toBe('r')
    // Copied by Azure (Put Blob From URL), not through this machine.
    expect(fake.state.requests.slice(before).filter((r) => r.method === 'GET' && r.url.includes('/ren/'))).toEqual([])
  }, 30000)

  it('reads the head of a blob (F3)', async () => {
    fake.state.put('acct', 'rd', 'f.txt', 'hello azure\nline 2')
    const r = (await s.request('read', { path: `${acct}\\rd\\f.txt`, max: 1000 })) as { text: string; truncated: boolean; size: number }
    expect(r).toMatchObject({ text: 'hello azure\nline 2', truncated: false, size: 18 })
    expect(await evaluate(`(Get-Content -LiteralPath ${q(`${acct}\\rd\\f.txt`)}) -join '|'`)).toBe('hello azure|line 2')
  }, 30000)

  it('reads bytes of a blob at an offset for the hex view (#164)', async () => {
    const text = Array.from({ length: 20_000 }, (_, i) => String(i % 10).repeat(10)).join('')
    fake.state.put('acct', 'rd', 'big.txt', text)
    for (const offset of [150_000, 10]) {
      const r = await s.request('readRange', { path: `${acct}\\rd\\big.txt`, offset, length: 20 })
      expect(r).toMatchObject({ size: 200_000, offset })
      expect(Buffer.from(r.data, 'base64').toString()).toBe(text.slice(offset, offset + 20))
    }
    // Finding bytes in it (#165), forward and back.
    const pattern = Buffer.from('7777777777888').toString('base64')
    const path = `${acct}\\rd\\big.txt`
    expect(await s.request('findBytes', { path, patterns: [pattern], from: 0 })).toMatchObject({ size: 200_000, offset: 70 })
    expect((await s.request('findBytes', { path, patterns: [pattern], from: 200_000, back: true })).offset).toBe(199_970)
  }, 30000)

  it('folder size', async () => {
    fake.state.put('acct', 'size', 'a.txt', '12345')
    fake.state.put('acct', 'size', 'sub/b.txt', '123')
    expect(((await s.request('dirSize', { path: `${acct}\\size` })) as { size: number }).size).toBe(8)
  }, 30000)

  it('round-trips odd names', async () => {
    files({ 'odd/a b#%+.txt': 'odd', 'odd/ü.txt': 'umlaut' })
    const r = await typed(`Copy-PcItem -LiteralPath ${q(disk('odd', 'a b#%+.txt'))},${q(disk('odd', 'ü.txt'))} -Destination ${q(`${acct}\\odd`)}`)
    expect(r?.success).toBe(true)
    expect(blobNames('odd')).toEqual(['a b#%+.txt', 'ü.txt'])
    mkdirSync(disk('oddback'), { recursive: true })
    const back = await typed(`Copy-PcItem -LiteralPath ${q(`${acct}\\odd\\a b#%+.txt`)},${q(`${acct}\\odd\\ü.txt`)} -Destination ${q(disk('oddback'))}`)
    expect(back?.success).toBe(true)
    expect(readFileSync(disk('oddback', 'a b#%+.txt'), 'utf8')).toBe('odd')
    expect(readFileSync(disk('oddback', 'ü.txt'), 'utf8')).toBe('umlaut')
  }, 30000)

  it('Test-PcPlugin passes for Azure', async () => {
    const dir = join(bridgeDir, '..', 'plugins', 'Azure')
    const json = await evaluate(`Test-PcPlugin ${q(dir)} 3>$null | Select-Object Status, Providers, Commands, MenuItems, HotlistItems | ConvertTo-Json -Compress -Depth 3`)
    const raw = JSON.parse(json) as { Status: string; Providers: string[]; Commands: string[]; MenuItems: string[]; HotlistItems: string[] }
    const r = { Status: raw.Status, Providers: [raw.Providers].flat(), Commands: [raw.Commands].flat(), Menu: [raw.MenuItems].flat(), Hotlist: [raw.HotlistItems].flat() }
    expect(r.Status).toBe('ok')
    expect(r.Providers).toContain('Azure')
    expect(r.Commands).toContain('azure-signin')
    expect(r.Menu).toEqual(expect.arrayContaining(['Copy URL', 'Sign in to Azure…']))
    expect(r.Hotlist).toContain('Azure')
  }, 60000)

  it('Copy URL has no query', async () => {
    s.setSelection(
      { dir: c1, provider: 'Azure', selected: [`${c1}\\f.txt`], cursor: `${c1}\\f.txt` },
      { dir: root, provider: 'FileSystem', selected: [], cursor: null },
    )
    try {
      expect((await typed(`& { ${await evaluate("($__pcKeys.menu | Where-Object { $_.title -eq 'Copy URL' -and @($_.scope.provider) -contains 'Azure' }).script")} }`))?.success).toBe(true)
      expect(await evaluate('Get-Clipboard -Raw')).toBe(`${fake.url}/blob/acct/c1/f.txt`)
    } finally {
      s.setSelection(
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
    }
  }, 30000)

  it('no sign-in shows the sign-in message', async () => {
    const saved = { arm: process.env.PWSHCMD_AZURE_ARM_URL, token: process.env.PWSHCMD_AZURE_TEST_TOKEN }
    process.env.PWSHCMD_AZURE_ARM_URL = `${fake.url}/arm/`
    delete process.env.PWSHCMD_AZURE_TEST_TOKEN
    const s2 = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
    try {
      const hello = waitFor(s2, 'hello', 30000)
      const plugins = waitFor(s2, 'plugins', 30000)
      await s2.start()
      await hello
      await plugins
      await expect(s2.request('list', { path: 'Az:\\' })).rejects.toThrow(
        'Azure sign-in for home has expired or is missing: run Connect-AzAccount -Tenant home (or az login --tenant home), then Ctrl+R.',
      )
    } finally {
      s2.dispose()
      for (const [k, v] of [['PWSHCMD_AZURE_ARM_URL', saved.arm], ['PWSHCMD_AZURE_TEST_TOKEN', saved.token]] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }, 120000)
})

describe('s3', () => {
  let s: PwshSession
  let fake: Awaited<ReturnType<typeof startFakeS3>>
  let root: string
  let n = 0
  const dev = 'S3:\\dev'
  const data = `${dev}\\data`
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const names = (l: Listing): [string, boolean][] => l.items.map((i): [string, boolean] => [i.n, i.d]).sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1))
  const disk = (...parts: string[]): string => join(root, 'disk', ...parts)
  const files = (tree: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(tree)) {
      mkdirSync(dirname(disk(rel)), { recursive: true })
      writeFileSync(disk(rel), content)
    }
  }
  const obj = (bucket: string, key: string): string | undefined => fake.state.buckets.get(bucket)?.get(key)?.data.toString('utf8')
  const keys = (bucket: string): string[] => [...(fake.state.buckets.get(bucket)?.keys() ?? [])].sort()
  const AWS_VARS = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE',
    'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'PWSHCMD_AWS_TEST_URL', 'PWSHCMD_S3_BUCKETS_FILE', 'PATH']

  async function evaluate(expr: string): Promise<string> {
    const file = join(root, `eval-${++n}.txt`)
    await s.request('run', { kind: 'silent', script: `$(${expr}) | Out-String | Set-Content -LiteralPath ${q(file)}` })
    return readFileSync(file, 'utf8').trim()
  }

  async function answering<T>(answer: OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: Extract<BridgeEvent, { t: 'overwrite' }>[] }> {
    const asked: Extract<BridgeEvent, { t: 'overwrite' }>[] = []
    const on = (e: BridgeEvent): void => {
      if (e.t !== 'overwrite') return
      asked.push(e)
      void s.request('overwrite', { ask: e.ask, answer })
    }
    s.on('event', on)
    try {
      return { result: await run(), asked }
    } finally {
      s.off('event', on)
    }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-s3-')))
    fake = await startFakeS3()
    fake.state.put('data', 'f.txt', 'hello')
    fake.state.put('data', 'dir/', '')
    fake.state.put('data', 'dir/x.txt', 'x')
    fake.state.put('data', 'a[1].txt', 'w')
    for (let i = 1; i <= 5; i++) fake.state.put('many', `b${i}.txt`, String(i))
    for (const b of ['up', 'big', 'ow', 'mv', 'del', 'f7', 'ren']) fake.state.bucket(b)
    fake.state.put('hidden', 'h.txt', 'h')
    fake.state.regions.set('hidden', 'eu-west-3')
    // The shared config (never the user's): keys, a key that may not list buckets, an aws login profile whose
    // credentials only the (fake) CLI gives, and an SSO profile without a cached session.
    writeFileSync(join(root, 'config'), [
      '[profile dev]', 'region = eu-north-1',
      '[profile limited]', 'region = eu-north-1',
      '[profile cli]', 'login_session = arn:aws:iam::123456789012:user/pwshcmd-test', 'region = eu-north-1',
      '[profile sso-dev]', 'sso_session = pwshcmd-test-corp', 'sso_account_id = 123456789012', 'sso_role_name = Dev', 'region = eu-north-1',
      '[sso-session pwshcmd-test-corp]', 'sso_region = eu-north-1', 'sso_start_url = https://example.awsapps.com/start', '',
    ].join('\n'))
    writeFileSync(join(root, 'credentials'), [
      '[dev]', 'aws_access_key_id = AKIDINTTEST00001', 'aws_secret_access_key = int-secret-1',
      '[limited]', 'aws_access_key_id = AKIDLIMITED00001', 'aws_secret_access_key = limited-secret', '',
    ].join('\n'))
    // A fake AWS CLI first on PATH: export-credentials works for profile cli only.
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'bin', 'aws.cmd'), [
      '@echo off',
      'if "%~4"=="cli" (',
      '  echo {"Version": 1, "AccessKeyId": "ASIACLITEST00001", "SecretAccessKey": "cli-secret", "SessionToken": "cli-token", "Expiration": "2099-01-01T00:00:00Z"}',
      '  exit /b 0',
      ')',
      'echo Error when retrieving token from sso: Token has expired and refresh failed 1>&2',
      'exit /b 255', '',
    ].join('\r\n'))
    const saved = Object.fromEntries(AWS_VARS.map((k) => [k, process.env[k]]))
    for (const k of AWS_VARS) if (k !== 'PATH') delete process.env[k]
    process.env.AWS_CONFIG_FILE = join(root, 'config')
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(root, 'credentials')
    process.env.PWSHCMD_AWS_TEST_URL = fake.url
    process.env.PWSHCMD_S3_BUCKETS_FILE = join(root, 's3-buckets.json')
    process.env.PATH = `${join(root, 'bin')};${saved.PATH ?? ''}`
    try {
      s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
      const hello = waitFor(s, 'hello', 30000)
      const plugins = waitFor(s, 'plugins', 30000)
      await s.start()
      await hello
      await plugins
    } finally {
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }, 120000)

  afterAll(async () => {
    s?.dispose()
    await fake?.close()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // pwsh may still hold its folder
    }
  })

  it('lists every level', async () => {
    const top = await s.request('list', { path: 'S3:\\' })
    expect(top).toMatchObject({ provider: 'S3', path: 'S3:\\', parent: null })
    expect(names(top)).toEqual([['cli', true], ['dev', true], ['limited', true], ['sso-dev', true]])
    expect(names(await s.request('list', { path: dev })).filter(([b]) => ['data', 'many'].includes(b))).toEqual([['data', true], ['many', true]])
    const l = await s.request('list', { path: data })
    expect(l).toMatchObject({ provider: 'S3', path: data, parent: dev })
    expect(names(l)).toEqual([['a[1].txt', false], ['dir', true], ['f.txt', false]])
    expect(l.items.find((i) => i.n === 'f.txt')!.s).toBe(5)
    // The folder's marker object is the folder, not a file in it.
    expect(names(await s.request('list', { path: `${data}\\dir` }))).toEqual([['x.txt', false]])
    // Every request was signed by the profile's key.
    expect(fake.state.requests.every((r) => r.key === 'AKIDINTTEST00001')).toBe(true)
  }, 30000)

  it('cd and gci in the terminal', async () => {
    expect((await typed(`cd ${q(data)}`))?.success).toBe(true)
    try {
      expect(await evaluate('(Get-Location).Path')).toBe(data)
      expect(await evaluate("(gci).Name -join ','")).toBe('dir,a[1].txt,f.txt')
      expect(await evaluate("(gci dir).Name -join ','")).toBe('x.txt')
      expect(await evaluate('Get-Content -LiteralPath f.txt')).toBe('hello')
      expect(await evaluate(`Test-Path -LiteralPath ${q(`${data}\\a[1].txt`)}`)).toBe('True')
      expect(await evaluate(`Test-Path -LiteralPath ${q(`${data}\\nope.txt`)}`)).toBe('False')
    } finally {
      await typed(`cd ${q(root)}`)
    }
  }, 30000)

  it('pages large folders', async () => {
    fake.state.pageSize = 2
    try {
      const before = fake.state.requests.length
      expect(names(await s.request('list', { path: `${dev}\\many` })).length).toBe(5)
      expect(fake.state.requests.slice(before).filter((r) => r.url.startsWith('/many/?') && r.url.includes('continuation-token=')).length).toBe(2)
    } finally {
      fake.state.pageSize = 1000
    }
  }, 30000)

  it('shows the format view and the drive', async () => {
    const l = await s.request('list', { path: data, format: true })
    expect(l.format?.columns.map((c) => c.label)).toEqual(['Name', 'Kind', 'Length', 'LastWriteTime', 'Region', 'StorageClass', 'Credentials', 'Uri'])
    expect(l.items[l.items.findIndex((i) => i.n === 'f.txt')].f?.slice(0, 3)).toEqual(['f.txt', 'Object', '5'])
    const drives = (await s.request('drives', {})) as DriveInfo[]
    expect(drives.find((d) => d.name === 'S3')).toMatchObject({ provider: 'S3', path: 'S3:\\', description: 'Amazon S3' })
  }, 30000)

  it('copies a folder from disk into a bucket and back, with a Mark of the Web', async () => {
    files({ 'tree/a.txt': 'alpha', 'tree/sub/b.txt': 'beta' })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('tree'))} -Destination ${q(`${dev}\\up`)}`))?.success).toBe(true)
    expect(obj('up', 'tree/a.txt')).toBe('alpha')
    expect(obj('up', 'tree/sub/b.txt')).toBe('beta')
    expect(fake.state.buckets.get('up')!.get('tree/a.txt')!.contentType).toBe('text/plain')
    mkdirSync(disk('back'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${dev}\\up\\tree`)} -Destination ${q(disk('back'))}`))?.success).toBe(true)
    expect(readFileSync(disk('back', 'tree', 'sub', 'b.txt'), 'utf8')).toBe('beta')
    expect(readFileSync(disk('back', 'tree', 'a.txt') + ':Zone.Identifier', 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
  }, 30000)

  it('uploads a large file in parts and reads it back in ranges', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024 + 7)
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff
    mkdirSync(disk('big'), { recursive: true })
    writeFileSync(disk('big', 'big.bin'), big)
    const before = fake.state.requests.length
    expect((await typed(`Copy-PcItem -LiteralPath ${q(disk('big', 'big.bin'))} -Destination ${q(`${dev}\\big`)}`))?.success).toBe(true)
    expect(fake.state.buckets.get('big')!.get('big.bin')!.data.equals(big)).toBe(true)
    expect(fake.state.requests.slice(before).filter((r) => r.url.includes('partNumber=')).length).toBe(2)
    expect(fake.state.uploads.size).toBe(0)
    mkdirSync(disk('bigback'), { recursive: true })
    expect((await typed(`Copy-PcItem -LiteralPath ${q(`${dev}\\big\\big.bin`)} -Destination ${q(disk('bigback'))}`))?.success).toBe(true)
    expect(readFileSync(disk('bigback', 'big.bin')).equals(big)).toBe(true)
  }, 60000)

  it('asks before overwriting an object', async () => {
    files({ 'ow/a.txt': 'newer' })
    fake.state.put('ow', 'a.txt', 'old')
    const cmd = `Copy-PcItem -LiteralPath ${q(disk('ow', 'a.txt'))} -Destination ${q(`${dev}\\ow`)}`
    const skipped = await answering('skip', () => typed(cmd))
    expect(skipped.result?.success).toBe(true)
    expect(skipped.asked.map((e) => [e.target, e.src.size, e.dst.size])).toEqual([[`${dev}\\ow\\a.txt`, 5, 3]])
    expect(obj('ow', 'a.txt')).toBe('old')
    const forced = await answering('cancel', () => typed(`${cmd} -Force`))
    expect(forced.asked).toEqual([])
    expect(obj('ow', 'a.txt')).toBe('newer')
  }, 30000)

  it('moves a file into S3, deletes a folder, makes a folder', async () => {
    files({ 'mv/m.txt': 'moved' })
    expect((await typed(`Move-PcItem -LiteralPath ${q(disk('mv', 'm.txt'))} -Destination ${q(`${dev}\\mv`)}`))?.success).toBe(true)
    expect(obj('mv', 'm.txt')).toBe('moved')
    expect(existsSync(disk('mv', 'm.txt'))).toBe(false)

    fake.state.put('del', 'd/a.txt', 'a')
    fake.state.put('del', 'd/e/b.txt', 'b')
    fake.state.put('del', 'keep.txt', 'k')
    expect((await typed(`Remove-Item -LiteralPath ${q(`${dev}\\del\\d`)} -Recurse -Force`))?.success).toBe(true)
    expect(keys('del')).toEqual(['keep.txt'])

    expect((await typed(`New-Item -ItemType Directory -Path ${q(`${dev}\\f7\\v`)} | Out-Null`))?.success).toBe(true)
    expect(keys('f7')).toEqual(['v/'])
    expect(names(await s.request('list', { path: `${dev}\\f7` }))).toEqual([['v', true]])
  }, 30000)

  it('renames inside S3 without downloading', async () => {
    fake.state.put('ren', 'old.txt', 'r')
    fake.state.put('ren', 'd/x.txt', 'x')
    const before = fake.state.requests.length
    expect((await typed(`Rename-Item -LiteralPath ${q(`${dev}\\ren\\old.txt`)} -NewName new.txt`))?.success).toBe(true)
    expect((await typed(`Rename-Item -LiteralPath ${q(`${dev}\\ren\\d`)} -NewName e`))?.success).toBe(true)
    expect(keys('ren')).toEqual(['e/', 'e/x.txt', 'new.txt'])
    expect(fake.state.requests.slice(before).filter((r) => r.method === 'GET' && /^\/ren\/[^?]/.test(r.url))).toEqual([])
  }, 30000)

  it('remembers a bucket opened by path when the profile cannot list buckets', async () => {
    await expect(s.request('list', { path: 'S3:\\limited' })).rejects.toThrow(/cannot list buckets \(s3:ListAllMyBuckets\)/)
    expect(names(await s.request('list', { path: 'S3:\\limited\\hidden' }))).toEqual([['h.txt', false]])
    expect(readFileSync(join(root, 's3-buckets.json'), 'utf8')).toContain('"hidden"')
    expect(names(await s.request('list', { path: 'S3:\\limited' }))).toEqual([['hidden', true]])
    expect(await evaluate("(Get-Item -LiteralPath 'S3:\\limited\\hidden').Region")).toBe('eu-west-3')
    expect(await evaluate("Remove-S3RememberedBucket -LiteralPath 'S3:\\limited\\hidden'; 'ok'")).toBe('ok')
    await expect(s.request('list', { path: 'S3:\\limited' })).rejects.toThrow(/cannot list buckets/)
  }, 30000)

  it('gets credentials from the AWS CLI when its own source has none', async () => {
    const before = fake.state.requests.length
    expect(names(await s.request('list', { path: 'S3:\\cli\\many' })).length).toBe(5)
    expect(fake.state.requests.slice(before).every((r) => r.key === 'ASIACLITEST00001')).toBe(true)
  }, 30000)

  it('names the sign-in command when a profile has no credentials', async () => {
    await expect(s.request('list', { path: 'S3:\\sso-dev' })).rejects.toThrow(
      'AWS sign-in for profile sso-dev has expired or is missing: run aws sso login --profile sso-dev, then Ctrl+R.',
    )
  }, 30000)

  it('makes presigned URLs that S3 accepts', async () => {
    const url = await evaluate("[PwshCommander.S3.S3Presign]::Url('S3:\\dev\\data\\f.txt', 600)")
    expect(url).toContain('X-Amz-Expires=600')
    expect(url).not.toContain('int-secret-1')
    const r = await fetch(url)
    expect(r.status).toBe(200)
    expect(await r.text()).toBe('hello')
  }, 30000)

  it('Copy S3 URI copies the s3:// address', async () => {
    s.setSelection(
      { dir: data, provider: 'S3', selected: [`${data}\\f.txt`], cursor: `${data}\\f.txt` },
      { dir: root, provider: 'FileSystem', selected: [], cursor: null },
    )
    try {
      const script = await evaluate("($__pcKeys.menu | Where-Object { $_.title -eq 'Copy S3 URI' }).script")
      expect(await evaluate("$selPaths -join '|'")).toBe(`S3:\\dev\\data\\f.txt`)
      expect(await evaluate("(Get-Item -LiteralPath $selPaths).Uri")).toBe('s3://data/f.txt')
      expect((await typed(`& { ${script} }`))?.success).toBe(true)
      expect(await evaluate('Get-Clipboard -Raw')).toBe('s3://data/f.txt')
    } finally {
      s.setSelection(
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
        { dir: root, provider: 'FileSystem', selected: [], cursor: null },
      )
    }
  }, 30000)
})

// #88: virtual files (classic Outlook's attachments) dropped on a panel. The app hands the source's data object,
// marshaled for another process, to the session (`dropShare`), where the drop is the folder Drop:\<id>; the copy
// itself is a typed Copy-PcItem/Move-PcItem. The source here is a pwsh of its own (fixtures/DropSource.cs).
describe('virtual file drops', () => {
  let s: PwshSession
  let root: string
  let id = 0
  const typed = (script: string) => s.request('run', { kind: 'typed', script })
  const dropPaths = (drop: { id: number; names: string[] }): string => ps.pathsArg([], drop.names.map((n) => `Drop:\\${drop.id}\\${n}`), false, Infinity)

  /** Starts a fake drag source with items; returns its objref and a way to read which contents it served. */
  async function source(items: { name: string; text?: string; medium?: string }[]): Promise<{ objref: string; calls: () => Promise<string[]>; end: () => void }> {
    const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(__dirname, 'fixtures', 'dropSource.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    const waiters: ((line: string) => void)[] = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        waiters.shift()?.(line)
      }
    })
    const next = (): Promise<string> => new Promise((res) => waiters.push(res))
    const first = next()
    child.stdin.write(JSON.stringify(items) + '\n')
    const line = await first
    expect(line.startsWith('OBJREF ')).toBe(true)
    return {
      objref: line.slice(7),
      calls: async () => {
        const answer = next()
        child.stdin.write('calls\n')
        return JSON.parse(await answer) as string[]
      },
      end: () => {
        child.stdin.end()
        child.kill()
      },
    }
  }

  async function share(objref: string): Promise<{ id: number; names: string[] }> {
    const drop = ++id
    const r = (await s.request('dropShare', { drop, objref })) as { names: string[] }
    return { id: drop, names: r.names }
  }

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pwshcmd-drops-')))
    s = new PwshSession({ bridgeDir, cwd: root, cols: 120, rows: 30 })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    await hello
  }, 120000)

  afterAll(() => {
    s?.dispose()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // pwsh may still hold its location here while it exits
    }
  })

  it('copies attachments out of Drop:\\ with Copy-PcItem', async () => {
    const src = await source([
      { name: 'Re: Invoice.txt', text: 'invoice' },
      { name: 'docs' },
      { name: 'docs\\b.txt', text: 'beta', medium: 'hglobal' },
      { name: 'mail.msg', text: 'storage', medium: 'storage' },
    ])
    try {
      const drop = await share(src.objref)
      expect(drop.names).toEqual(['Re_ Invoice.txt', 'docs', 'mail.msg'])
      const dest = join(root, 'out')
      mkdirSync(dest)
      const r = await typed(ps.copyCmd(dropPaths(drop), dest, false))
      expect(r?.success).toBe(true)
      expect(readFileSync(join(dest, 'Re_ Invoice.txt'), 'utf8')).toBe('invoice')
      expect(readFileSync(join(dest, 'docs', 'b.txt'), 'utf8')).toBe('beta')
      expect(statSync(join(dest, 'mail.msg')).size).toBeGreaterThan(0)
      expect(readFileSync(join(dest, 'Re_ Invoice.txt:Zone.Identifier'), 'utf8')).toContain('ZoneId=3')
      expect((await src.calls()).sort()).toEqual(['0:stream', '2:hglobal', '3:storage'])
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)

  it('moves with Move-PcItem: the moved items leave Drop:\\', async () => {
    const src = await source([{ name: 'a.txt', text: 'alpha' }, { name: 'b.txt', text: 'beta' }])
    try {
      const drop = await share(src.objref)
      const dest = join(root, 'moved')
      mkdirSync(dest)
      const r = await typed(ps.moveCmd(dropPaths(drop), dest, false))
      expect(r?.success).toBe(true)
      expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('alpha')
      expect(readFileSync(join(dest, 'b.txt'), 'utf8')).toBe('beta')
      const left = join(root, 'left.txt')
      await s.request('run', { kind: 'silent', script: `@(Get-ChildItem ${q(`Drop:\\${drop.id}`)}).Count | Set-Content -LiteralPath ${q(left)}` })
      expect(readFileSync(left, 'utf8').trim()).toBe('0')
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)

  it('asks before overwriting, like any copy', async () => {
    const src = await source([{ name: 'x.txt', text: 'new' }])
    try {
      const drop = await share(src.objref)
      const dest = join(root, 'over')
      mkdirSync(dest)
      writeFileSync(join(dest, 'x.txt'), 'old')
      const asked: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer: 'skip' })
      }
      s.on('event', on)
      await typed(ps.copyCmd(dropPaths(drop), dest, false)).finally(() => s.off('event', on))
      expect(asked).toHaveLength(1)
      expect(readFileSync(join(dest, 'x.txt'), 'utf8')).toBe('old')
      await s.request('dropRelease', { drop: drop.id })
    } finally {
      src.end()
    }
  }, 60000)
})
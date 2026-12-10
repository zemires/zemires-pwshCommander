// Integration test: real pwsh.exe under ConPTY + the built bridge. Run with `pnpm test:int`
// (needs `pnpm bridge` first). Exercises the risky part of the design: running UI requests
// on the main runspace while PSReadLine waits at the prompt.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PwshSession } from './session'
import type { BridgeEvent, JobInfo, PcKeysDef, ProgressBar } from '../shared/protocol'
import { defaultKeymap, keymapFromDef } from '../renderer/src/lib/keys'
import { q } from '../renderer/src/lib/ps'

const bridgeDir = resolve(__dirname, '../../resources/bridge')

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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pwshcmd-'))
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.txt'), 'hello')
    writeFileSync(join(dir, "it's.txt"), 'quote')
    s = new PwshSession({ bridgeDir, cwd: dir, cols: 120, rows: 30 })
    s.on('data', (d: string) => (out += d))
    s.on('event', (e: BridgeEvent) => {
      if (e.t === 'keys') startupKeys = e.def
    })
    const hello = waitFor(s, 'hello', 30000)
    await s.start()
    await hello.catch((e: Error) => {
      throw new Error(`${e.message}\n--- terminal output ---\n${out}`)
    })
    await waitFor(s, 'prompt', 30000).catch(() => undefined)
  }, 60000)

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
  })

  it('lists other providers', async () => {
    const l = await s.request('list', { path: 'HKCU:\\Software' })
    expect(l.provider).toBe('Registry')
    expect(l.items.length).toBeGreaterThan(0)
  })

  it('runs a silent cd on the main runspace while at the prompt', async () => {
    const sub = join(dir, 'sub')
    const loc = waitFor(s, 'loc')
    await s.request('cd', { path: sub })
    expect((await loc).path).toBe(sub)
  }, 20000)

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
      const km = keymapFromDef(def.keys)
      expect(km.errors).toEqual([])
      expect(Object.fromEntries(km.map)).toEqual(Object.fromEntries(defaultKeymap()))
      expect(def.commands.map((c) => c.name)).toEqual(['zip'])
      const extract = def.menu.find((m) => m.title === 'Extract here')
      expect(extract).toMatchObject({ target: 'file', ext: ['zip'] })
      expect(extract?.script).toContain('Expand-Archive')
      expect(def.menu.find((m) => m.title === 'Calculate size')).toMatchObject({ target: 'dir', action: 'toggleSelectSize' })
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
      expect(def.keys).toHaveLength(2)
      const h = def.keys[0]
      expect(h).toMatchObject({ chord: 'ctrl+shift+h', title: 'Hello', silent: true, terminal: false })
      expect(def.menu[0]).toMatchObject({ title: 'Hi', target: 'file', ext: ['txt', 'md'] })
      expect(def.menu[1]).toMatchObject({ separator: true })
      await s.request('run', { kind: 'silent', script: h.script! })
      expect(readFileSync(result, 'utf8').trim()).toBe('hello from keys.ps1')
    }, 20000)

    it('reports errors of a broken file and keeps the session working', async () => {
      const file = join(dir, 'keys-bad.ps1')
      writeFileSync(file, ['Set-PcKey Ctrl+Banana copy', 'Set-PcKey F9 copy -Bogus 1', 'Set-PcKey F2 reread', "throw 'boom'", 'Set-PcKey F3 view'].join('\n'))
      const def = await loadKeys(file)
      // Each bad line is reported; the lines after it, even after a throw, still load.
      expect(def.keys.map((k) => k.chord)).toEqual(['F2', 'F3'])
      expect(def.errors.join('\n')).toMatch(/Ctrl\+Banana/)
      expect(def.errors.join('\n')).toMatch(/Bogus/)
      expect(def.errors.join('\n')).toMatch(/boom \(line 4\)/)
      const l = await s.request('list', { path: dir })
      expect(l.items.length).toBeGreaterThan(0)
      // Back to the shipped file for the tests that follow.
      const back = await loadKeys(resolve(bridgeDir, '..', 'keys.ps1'))
      expect(back.errors).toEqual([])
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
        const timer = setTimeout(() => rej(new Error('timeout waiting for job state')), timeout)
        const on = (e: BridgeEvent): void => {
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
      const done = waitForJob((j) => j.name.startsWith('Copy a.txt') && !['Running', 'NotStarted'].includes(j.state))
      await s.request('run', { kind: 'typed', script: `Start-PcJob Copy '${join(dir, 'a.txt')}' '${ro}' | Out-Null` })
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

  it('reads a file head for the viewer', async () => {
    const h = await s.request('read', { path: join(dir, 'a.txt') })
    expect(h.text).toBe('hello')
    expect(h.binary).toBe(false)
  })
})

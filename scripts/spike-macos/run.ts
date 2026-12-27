// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// macOS spike (docs/design/plans/2026-12-27-macos-spike.md): runs the checks against the portable bridge that
// prepare.ts built and writes out/spike-macos/report.md. Gates decide the exit code; measurements only inform.
//   node scripts/spike-macos/prepare.ts && node scripts/spike-macos/run.ts
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { arch, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sleep, SpikeSession, until, WAKES, type Options } from './session.ts'

const windows = process.platform === 'win32'
const outDir = resolve(import.meta.dirname, '../../out/spike-macos')
const bridgeDir = join(outDir, 'app/bridge')
const probe = join(import.meta.dirname, 'probe.mjs')
if (!existsSync(join(bridgeDir, 'PwshCommander.Bridge.dll'))) throw new Error('Run scripts/spike-macos/prepare.ts first.')

const q = (s: string): string => `'${s.replace(/'/g, "''")}'`
const pwsh = process.env.SPIKE_PWSH ?? findPwsh()
const version = execFileSync(pwsh, ['-NoProfile', '-Command', '"$($PSVersionTable.PSVersion), $([Runtime.InteropServices.RuntimeInformation]::FrameworkDescription), PSReadLine $((Get-Module PSReadLine -ListAvailable)[0].Version)"'], { encoding: 'utf8' }).trim()
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pc-spike-')))
const sub = join(dir, 'sub')
mkdirSync(sub)
writeFileSync(join(dir, 'a.txt'), 'hello')

interface Row {
  name: string
  gate: boolean
  ok: boolean
  detail: string
}
const rows: Row[] = []
const logs: string[] = []
let wake = WAKES[0]

async function check(name: string, gate: boolean, body: () => Promise<string>, s?: SpikeSession): Promise<void> {
  const start = performance.now()
  let row: Row
  try {
    row = { name, gate, ok: true, detail: await body() }
  } catch (e) {
    row = { name, gate, ok: false, detail: (e as Error).message }
    if (s) logs.push(`### ${name}\n\nScreen:\n\n\`\`\`text\n${s.screen().slice(-2500)}\n\`\`\`\n\nLast terminal output:\n\n\`\`\`json\n${JSON.stringify(s.raw.slice(-800))}\n\`\`\``)
  }
  rows.push(row)
  console.log(`${row.ok ? 'ok  ' : 'FAIL'} ${name} (${Math.round(performance.now() - start)} ms): ${row.detail}`)
}

const assert = (cond: unknown, message: string): void => {
  if (!cond) throw new Error(message)
}
const read = (f: string): string | undefined => (existsSync(f) ? readFileSync(f, 'utf8').trim() : undefined)
const ms = (n: number): string => `${n.toFixed(1)} ms`

async function open(more: Partial<Options> = {}): Promise<SpikeSession> {
  const s = new SpikeSession({ bridgeDir, cwd: dir, pwsh, ...more })
  s.wake = wake
  try {
    await s.start()
    await s.event('hello', 0, 45_000)
    await s.event('prompt', 0, 45_000)
    return s
  } catch (e) {
    logs.push(`### Session start\n\n\`\`\`json\n${JSON.stringify(s.raw.slice(-3000))}\n\`\`\``)
    s.dispose()
    throw e
  }
}

/**
 * Silent folder changes, one after the other: the time until the prompt shows the new folder. The answer to the app
 * comes before the redraw, and only the redraw asks the terminal for the cursor.
 */
async function cds(s: SpikeSession, n: number): Promise<{ median: number; p95: number; queries: number }> {
  const times: number[] = []
  const before = s.cursorQueries
  for (let i = 0; i < n; i++) {
    const start = performance.now()
    const to = i % 2 ? dir : sub
    await s.request('cd', { path: to })
    await until(() => inputLine(s).trimEnd().endsWith(`${to}>`), 5000, 'the prompt did not show the new folder')
    times.push(performance.now() - start)
    await sleep(60)
  }
  times.sort((a, b) => a - b)
  return { median: times[Math.floor(n / 2)], p95: times[Math.min(n - 1, Math.floor(n * 0.95))], queries: (s.cursorQueries - before) / n }
}

const cursorRow = (s: SpikeSession): number => s.term.buffer.active.baseY + s.term.buffer.active.cursorY

/** The line the cursor is on. */
const inputLine = (s: SpikeSession): string => {
  const b = s.term.buffer.active
  return b.getLine(b.baseY + b.cursorY)?.translateToString(true) ?? ''
}

async function main(): Promise<void> {
  let s!: SpikeSession
  await check('Session starts with the portable bridge', true, async () => {
    const start = performance.now()
    s = await open()
    const hello = s.events.find((e) => e.t === 'hello')!
    assert(hello.pid === s.pid, `hello from process ${String(hello.pid)}, started ${s.pid}`)
    return `prompt after ${Math.round(performance.now() - start)} ms, process id matches`
  })
  if (!s) return
  try {
    await check('Lists a folder in the background lane', true, async () => {
      const l = await s.request<{ path: string; items: { n: string }[] }>('list', { path: dir })
      const names = l.items.map((i) => i.n).sort()
      assert(names.join() === 'a.txt,sub', `got ${names.join()}`)
      return `path ${l.path}`
    }, s)

    await check('Wake: a silent cd runs at the prompt', true, async () => {
      const from = s.events.length
      const wakes = s.wakes
      const cd = s.request('cd', { path: sub }, 18_000)
      cd.catch(() => undefined)
      // The bridge waits for the wake it asked for, so the next key can answer the same request.
      for (const next of WAKES.slice(1)) {
        if (await Promise.race([cd.then(() => true), sleep(4000)])) break
        // What an unknown key left on the line must not end up in the next checks (Ctrl+E, Ctrl+U).
        if (!windows) s.write('\x05\x15')
        s.wake = wake = next
        s.write(next.bytes)
      }
      await cd
      const loc = await s.event('loc', from, 3000)
      assert(loc.path === sub, `location ${String(loc.path)}`)
      assert(s.wakes > wakes, 'no wake was written')
      await s.request('cd', { path: dir })
      return `answered to ${wake.key}, location followed`
    }, s)
    // Everything below needs the wake: without it each check would only wait for its timeout.
    if (!rows.at(-1)!.ok) return

    await check('A typed command runs and reports success and failure', true, async () => {
      const f = join(dir, 'typed.txt')
      const good = await s.request<{ success: boolean }>('run', { kind: 'typed', script: `Set-Content -LiteralPath ${q(f)} -Value typed` })
      assert(good.success && read(f) === 'typed', 'the command did not run')
      const bad = await s.request<{ success: boolean }>('run', { kind: 'typed', script: `Get-Item -LiteralPath ${q(join(dir, 'nope'))}` })
      assert(bad.success === false, 'a failing command was reported as successful')
      return 'both'
    }, s)

    await check('A half-typed line survives a cd and a typed command', true, async () => {
      const f = join(dir, 'half.txt')
      const half = `Set-Content -LiteralPath ${q(f)} -Va`
      s.write(half)
      await until(() => s.screen().includes('-Va'), 5000, 'the typed text did not show')
      await s.request('cd', { path: sub })
      await s.request('run', { kind: 'typed', script: '$null = 1' })
      await until(() => inputLine(s).trimEnd().endsWith('-Va'), 5000, 'the half-typed text did not come back')
      s.write('lue kept\r')
      await until(() => read(f) !== undefined, 5000, 'the finished line did not run')
      assert(read(f) === 'kept', `wrote ${read(f)}`)
      await s.request('cd', { path: dir })
      return 'kept, finished and run'
    }, s)

    await check('Twenty requests sent together are all answered', true, async () => {
      await Promise.all(Array.from({ length: 20 }, (_, i) => s.request('run', { kind: 'silent', script: `$r = ${i}` }, 10_000)))
      return `${s.wakes} wakes written so far`
    }, s)

    await check('Works after the terminal got smaller', true, async () => {
      s.resize(70, 12)
      await s.request('cd', { path: sub })
      await s.request('run', { kind: 'typed', script: '$null = 1' })
      s.resize(160, 30)
      await s.request('cd', { path: dir })
      return 'cd and command'
    }, s)

    // The bridge asks for a wake as soon as a new prompt starts, while pwsh waits for the terminal's answer there.
    await check('A wake during a cursor query is not lost', true, async () => {
      s.answerDelay = 20
      const queries = s.cursorQueries
      const rounds = 20
      for (let i = 0; i < rounds; i++) {
        const to = i % 2 ? dir : sub
        await s.request('run', { kind: 'typed', script: '$null = 1' }, 5000)
        await s.request('cd', { path: to }, 5000)
        // Nothing of the wake or the answer on the line, and the cursor right behind the prompt.
        await until(() => inputLine(s).trimEnd() === `PS ${to}>` && s.term.buffer.active.cursorX === `PS ${to}> `.length, 3000, `round ${i}: the prompt was not clean`)
      }
      s.answerDelay = 0
      return `${rounds} rounds, ${s.cursorQueries - queries} cursor queries answered after 20 ms`
    }, s)
    s.answerDelay = 0

    // Enter on a program that reads the keyboard, with a cd sent at almost the same moment.
    await check('Enter race: the session recovers', true, async () => {
      const rounds = 20
      let leaked = 0
      const dropped = s.wakesDropped
      for (let i = 0; i < rounds; i++) {
        const f = join(dir, `probe${i}.txt`)
        const from = s.events.length
        s.write(`& ${q(process.execPath)} ${q(probe)} ${q(f)}\r`)
        await sleep(i % 10)
        await s.request('cd', { path: i % 2 ? dir : sub }, 15_000)
        const got = await until(() => (existsSync(f) ? { hex: readFileSync(f, 'utf8') } : undefined), 10_000, `round ${i}: the program did not finish`)
        if (got.hex.includes(wake.bytes.toString('hex')) || got.hex.includes('efbfbd') || got.hex.includes(Buffer.from('[34;8~').toString('hex'))) leaked++
        await s.event('prompt', from, 10_000)
      }
      await s.request('cd', { path: dir }, 5000)
      return `the wake reached the program in ${leaked} of ${rounds} rounds; ${s.wakesDropped - dropped} wakes held back`
    }, s)

    for (const delay of [0, 5, 20, 50]) {
      s.answerDelay = delay
      await check(`cd until the prompt shows it, terminal answers after ${delay} ms`, false, async () => {
        const r = await cds(s, 20)
        return `median ${ms(r.median)}, p95 ${ms(r.p95)}, ${r.queries.toFixed(1)} cursor queries per cd`
      }, s)
      await check(`command until the next prompt, terminal answers after ${delay} ms`, false, async () => {
        const times: number[] = []
        const queries = s.cursorQueries
        for (let i = 0; i < 20; i++) {
          const row = cursorRow(s)
          const start = performance.now()
          await s.request('run', { kind: 'typed', script: '$null = 1' })
          await until(() => cursorRow(s) > row && inputLine(s).trimEnd() === `PS ${dir}>`, 5000, 'no new prompt')
          times.push(performance.now() - start)
          await sleep(4 * delay + 60)
        }
        times.sort((a, b) => a - b)
        return `median ${ms(times[10])}, p95 ${ms(times[19])}, ${((s.cursorQueries - queries) / 20).toFixed(1)} cursor queries per command`
      }, s)
    }
    s.answerDelay = 0

    await check('Errors the bridge logged', false, async () => {
      const errors = s.events.filter((e) => e.t === 'log' || (e.t === 'keys' && Array.isArray(e.errors) && e.errors.length > 0))
      return errors.length ? errors.map((e) => JSON.stringify(e).slice(0, 300)).join('; ') : 'none'
    })
  } finally {
    s.dispose()
  }

  // A terminal tab whose page is not loaded yet, or never answers.
  await check('Without any terminal answer', false, async () => {
    const start = performance.now()
    const t = await open({ answerDelay: null })
    try {
      const ready = performance.now() - start
      const r = await cds(t, 5)
      return `prompt after ${Math.round(ready)} ms, cd median ${ms(r.median)}`
    } finally {
      t.dispose()
    }
  })

  if (!windows) {
    await check('Login shell (-Login) keeps the process id', false, async () => {
      const t = await open({ args: ['-Login'] })
      try {
        const pid = t.events.find((e) => e.t === 'hello')!.pid
        const f = join(dir, 'path.txt')
        await t.request('run', { kind: 'silent', script: `$env:PATH | Set-Content -LiteralPath ${q(f)}` })
        return `${pid === t.pid ? 'same' : `different (${String(pid)}, started ${t.pid})`}; PATH ${read(f)}`
      } finally {
        t.dispose()
      }
    })
  }
}

function findPwsh(): string {
  if (windows) return 'pwsh.exe'
  const found = ['/opt/homebrew/bin/pwsh', '/usr/local/bin/pwsh', '/usr/local/microsoft/powershell/7/pwsh'].find((p) => existsSync(p))
  if (!found) throw new Error('PowerShell 7 not found; set SPIKE_PWSH to its path.')
  return found
}

let crash: unknown
try {
  await main()
} catch (e) {
  crash = e
}
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
const failed = rows.filter((r) => r.gate && !r.ok)
const cell = (t: string): string => t.replaceAll('|', '\\|').replaceAll('\n', ' ')
const report = [
  '# macOS spike report',
  '',
  `${new Date().toISOString()} · ${process.platform} ${release()} ${arch()} · pwsh ${version}`,
  '',
  windows ? '**Run on Windows: this checks the kit, not macOS.**\n' : '',
  `**Gates: ${rows.filter((r) => r.gate && r.ok).length} passed, ${failed.length} failed.**${crash ? ` The run broke off: ${String(crash)}` : ''}`,
  '',
  '| Check | Kind | Result | Detail |',
  '|---|---|---|---|',
  ...rows.map((r) => `| ${r.name} | ${r.gate ? 'gate' : 'measurement'} | ${r.ok ? 'ok' : '**failed**'} | ${cell(r.detail)} |`),
  '',
  ...logs,
  '',
].join('\n')
writeFileSync(join(outDir, 'report.md'), report)
console.log(`\nReport: ${join(outDir, 'report.md')}`)
process.exit(failed.length || crash || rows.length === 0 ? 1 : 0)

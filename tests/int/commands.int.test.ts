// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): background jobs, run as administrator, and command progress.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { waitFor } from './helpers'
import { dir, mainPid, out, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'
import type { BridgeEvent, JobInfo, ProgressBar } from '../../src/shared/protocol'

describe('PwshSession + bridge', () => {
  useBridgeSession()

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
      // -Subfolder: the job unpacks into a folder named after the archive.
      const outSub = join(dir, 'jobunzipsub')
      const unpackedSub = ended(`Unpack jobzip.zip → ${outSub}`)
      await s.request('run', { kind: 'typed', script: ps.jobCmd('Unpack', q(zip), outSub, false, true) })
      expect(await unpackedSub).toMatchObject(ok)
      expect(readFileSync(join(outSub, 'jobzip', 'jobzip', 'in', 'f.txt'), 'utf8')).toBe('zipped')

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

    it('leaves event handlers out of the list', async () => {
      const names = new Set<string>()
      const on = (e: BridgeEvent): void => {
        if (e.t === 'jobs') for (const j of e.jobs) names.add(j.name)
      }
      s.on('event', on)
      try {
        // Both are there at the next prompt, so an event with the real job would also have the handler.
        const done = waitForJob((j) => j.name === 'pc-real-job' && j.state === 'Completed')
        const script = "Register-EngineEvent PowerShell.OnIdle -Action { } | Out-Null; Start-ThreadJob -Name pc-real-job { 1 } | Out-Null; (Get-Job -Name PowerShell.OnIdle).Count"
        expect((await s.request('run', { kind: 'typed', script }))?.success).toBe(true)
        await done
        expect(names).not.toContain('PowerShell.OnIdle')
      } finally {
        s.off('event', on)
        await s.request('run', { kind: 'typed', script: 'Unregister-Event PowerShell.OnIdle; Remove-Job -Name PowerShell.OnIdle, pc-real-job -Force -ErrorAction Ignore' })
      }
    }, 30000)
  })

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
})

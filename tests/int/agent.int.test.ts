// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the agent’s bridge ops: find, help, capabilities, script checks, the last error.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { waitFor } from './helpers'
import { dir, s, useBridgeSession } from './bridgeSession'

describe('PwshSession + bridge', () => {
  useBridgeSession()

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

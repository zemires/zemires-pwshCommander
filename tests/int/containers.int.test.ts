// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Containers plugin against a fake docker/podman CLI.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { DialogEvent, DriveInfo, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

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
      const script = resolve(testsDir, 'fixtures/fakeContainerCli.mjs')
      for (const flavour of ['docker', 'podman'])
        writeFileSync(join(fake, `${flavour}.cmd`), `@echo off\r\nset "FAKE_CONTAINER_DIR=%~dp0"\r\n"${process.execPath}" "${script}" ${flavour} %*\r\nexit /b %errorlevel%\r\n`)
      copy = join(userDir, 'Containers')
      cpSync(resolve(testsDir, '../resources/plugins/Containers'), copy, { recursive: true })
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
})

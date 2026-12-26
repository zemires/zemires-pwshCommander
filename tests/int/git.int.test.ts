// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Git plugin: status, colours, commands (needs git).
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { hasGit, testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { BridgeEvent, DecorateEvent, DialogPreview, Listing } from '../../src/shared/protocol'

describe('plugins', () => {
  usePluginSession()

  describe('documented sample plugin', () => {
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
        cpSync(resolve(testsDir, '../resources/plugins/Git'), copy, { recursive: true })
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

      it('gives the tags of folders for their item menu: a repository root seen from its parent (#327)', async () => {
        const plain = join(root, 'plain')
        mkdirSync(plain, { recursive: true })
        const tags = async (paths: string[], want = ['git']): Promise<string[]> => (await s.request('folderTags', { paths, tags: want })).tags
        expect((await s.request('list', { path: root })).tags ?? null).toBeNull()
        expect(await tags([repo])).toEqual(['git'])
        expect(await tags([repo, join(repo, 'sub')])).toEqual(['git'])
        // Only what every folder has, and only what was asked for.
        expect(await tags([repo, plain])).toEqual([])
        expect(await tags([join(repo, '.git')])).toEqual([])
        expect(await tags([repo], ['other'])).toEqual([])
        expect(await tags([])).toEqual([])
      }, 30000)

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

        it('acts on a repository root selected in its parent folder (#327)', async () => {
          const select = (...names: string[]): void =>
            s.setSelection(
              { dir: root, provider: 'FileSystem', cursor: join(root, names[0]), selected: names.length > 1 ? names.map((n) => join(root, n)) : [] },
              { dir: root, provider: 'FileSystem', cursor: null, selected: [] },
            )
          select('gitwork')
          expect(await evaluate('"$source|$selPaths"')).toBe(`${root}|${work}`)
          const list = waitFor(s, 'list')
          expect(await typed('Show-GitChanges')).toBe(true)
          expect((await list).items.map((i) => i.p)).toContain(join(work, 'f.txt'))
          const ev = waitFor(s, 'dialog')
          await s.request('run', { kind: 'silent', script: 'Show-GitCommitDialog' })
          const d = await ev
          expect(d.title).toMatch(/ in gitwork$/)
          await s.request('dialogClose', { dialog: d.id })
          wgit('reset', '-q')
          expect(await typed('Add-GitItem $selPaths')).toBe(true)
          expect(short()).toEqual(['A  new ü.txt', 'M  f.txt'])
          expect(await typed('Restore-GitItem -Staged $selPaths')).toBe(true)
          expect(short()).toEqual([' M f.txt', '?? new ü.txt'])
          // Changes and Commit are of one repository.
          select('gitwork', 'gitrepo')
          expect(await evaluate('try { Show-GitChanges } catch { $_.Exception.Message }')).toMatch(/Select one repository/)
          select('plain')
          expect(await evaluate('try { Show-GitChanges } catch { $_.Exception.Message }')).toMatch(/Not in a Git work tree/)
        }, 60000)
      })
    })
  })
})

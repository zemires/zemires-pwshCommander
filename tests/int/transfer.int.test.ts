// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): copy and move with overwrite questions, and the Windows clipboard.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { waitFor, withClipboard } from './helpers'
import { dir, s, useBridgeSession } from './bridgeSession'
import * as ps from '../../src/renderer/src/lib/ps'
import type { BridgeEvent, OverwriteAnswer } from '../../src/shared/protocol'

describe('PwshSession + bridge', () => {
  useBridgeSession()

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

  // Ctrl+C / Ctrl+X / Ctrl+V: Set-PcClipboard puts a file drop list on the Windows clipboard, the
  // clipboard op reads it back (with Explorer's cut flag) and empties it. Uses the real clipboard.
  it('puts files on the Windows clipboard and reads them back', async () => {
    const clip = join(dir, 'clip')
    mkdirSync(join(clip, 'sub'), { recursive: true })
    writeFileSync(join(clip, 'a.txt'), 'a')
    const paths = [join(clip, 'a.txt'), join(clip, 'sub')]
    await withClipboard(async () => {
      expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(paths.map(q).join(','), false) }))?.success).toBe(true)
      expect(await s.request('clipboard', {})).toEqual({ paths, cut: false })
      expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(q(paths[0]), true) }))?.success).toBe(true)
      expect(await s.request('clipboard', {})).toEqual({ paths: [paths[0]], cut: true })
      await s.request('clipboard', { clear: true })
      expect((await s.request('clipboard', {})).paths).toEqual([])
      expect((await s.request('run', { kind: 'typed', script: ps.clipboardCmd(q(join(clip, 'missing')), false) }))?.success).toBe(false)
    })
  }, 30000)
})

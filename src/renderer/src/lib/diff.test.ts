// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { diffLines, isDiffFence } from './diff'

const short = (text: string): string[] => diffLines(text).map((l) => `${l.kind} ${l.old ?? '.'} ${l.new ?? '.'}`)

describe('diffLines', () => {
  it('numbers the lines from the hunk headers', () => {
    const text = ['diff --git a/x b/x', 'index 1..2 100644', '--- a/x', '+++ b/x', '@@ -3,3 +3,4 @@ function f() {', ' a', '-b', '+B', '+c', ' d', '@@ -20 +21 @@', '-y', '+z', '\\ No newline at end of file'].join('\n')
    expect(short(text)).toEqual([
      'file . .', 'file . .', 'file . .', 'file . .', 'hunk . .',
      'context 3 3', 'del 4 .', 'add . 4', 'add . 5', 'context 5 6',
      'hunk . .', 'del 20 .', 'add . 21', 'note . .',
    ])
  })
  it('tells removed "-- x" lines from file headers by the counts', () => {
    expect(short('@@ -1,2 +1,1 @@\n--- old comment\n ok\n--- a/next\n+++ b/next')).toEqual(['hunk . .', 'del 1 .', 'context 2 1', 'file . .', 'file . .'])
  })
  it('starts a new file even when a hunk is shorter than its header says', () => {
    expect(short('@@ -1,9 +1,9 @@\n a\ndiff --git a/x b/x\n--- a/x')).toEqual(['hunk . .', 'context 1 1', 'file . .', 'file . .'])
  })
  it('keeps numbering a hunk longer than its header says', () => {
    expect(short('@@ -1 +1 @@\n-a\n+b\n+c')).toEqual(['hunk . .', 'del 1 .', 'add . 1', 'add . 2'])
  })
  it('colours snippets without numbers', () => {
    expect(short('-a\n+b\n c')).toEqual(['del . .', 'add . .', 'context . .'])
    expect(short('@@ ... @@\n-a\n+b')).toEqual(['hunk . .', 'del . .', 'add . .'])
  })
  it('keeps every line as it was', () => {
    const text = '@@ -1,2 +1,2 @@\r\n a\r\n\r\n-b\r\n+c\r\n'
    expect(diffLines(text).map((l) => l.text).join('\n')).toBe(text.replaceAll('\r\n', '\n'))
  })
})

describe('isDiffFence', () => {
  it('knows diff and patch', () => {
    expect(['diff', 'Patch', 'different', ''].map(isDiffFence)).toEqual([true, true, false, false])
  })
})

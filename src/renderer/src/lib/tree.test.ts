// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { MAX_TREE_LINES, parseTree, treeKey, treeRows, withoutSentTrees, type TreeNode } from './tree'

/** The nodes as indented lines, folders with a `/`. */
const outline = (nodes: TreeNode[] | null, level = 0): string[] | null =>
  nodes && nodes.flatMap((n) => [`${'  '.repeat(level)}${n.name}${n.dir ? '/' : ''}${n.comment ? ` # ${n.comment}` : ''}`, ...outline(n.children, level + 1)!])

const SRC = ['src/', '  lib/', '    a.ts', '  main.ts', 'README.md']

describe('parseTree', () => {
  it('reads Unix tree', () => {
    const text = '.\n├── src\n│   ├── lib\n│   │   └── a.ts\n│   └── main.ts\n└── README.md\n\n2 directories, 3 files'
    expect(outline(parseTree(text))).toEqual(['./', ...SRC.map((l) => `  ${l}`)])
    expect(outline(parseTree(text.replaceAll('│   ', '│\u00a0\u00a0 ')))).toEqual(['./', ...SRC.map((l) => `  ${l}`)])
    expect(outline(parseTree('.\n|-- src\n|   |-- lib\n|   |   `-- a.ts\n|   `-- main.ts\n`-- README.md'))).toEqual(['./', ...SRC.map((l) => `  ${l}`)])
  })
  it('reads Windows tree /F and tree /F /A', () => {
    const text = 'Folder PATH listing for volume Data\nVolume serial number is 1234-ABCD\nC:.\n│   README.md\n│   \n├───empty\n└───src\n    │   main.ts\n    │   \n    └───lib\n            a.ts\n'
    const nodes = ['C:./', '  README.md', '  empty/', '  src/', '    main.ts', '    lib/', '      a.ts']
    expect(outline(parseTree(text))).toEqual(nodes)
    expect(outline(parseTree(text.replaceAll('│', '|').replace('├───', '+---').replaceAll('└───', '\\---')))).toEqual(nodes)
  })
  it('reads plain indentation by 2, 4 or tabs', () => {
    const text = 'src/\n  lib\n    a.ts\n  main.ts\nREADME.md'
    expect(outline(parseTree(text))).toEqual(SRC)
    expect(outline(parseTree(text.replaceAll('  ', '    ').replaceAll('\n', '\r\n')))).toEqual(SRC)
    expect(outline(parseTree(text.replaceAll('  ', '\t')))).toEqual(SRC)
  })
  it('marks folders by a trailing slash', () => {
    expect(outline(parseTree('a/\nb\\\nc'))).toEqual(['a/', 'b/', 'c'])
  })
  it('splits comments off', () => {
    expect(outline(parseTree('src/ # the code\n  C #1.txt\n  a # b.txt  # 3 KB\n# … 12 more'))).toEqual(['src/ # the code', '  C #1.txt', '  a # b.txt # 3 KB', ' # … 12 more'])
  })
  it('gives null for text that is no tree', () => {
    expect(parseTree('')).toBeNull()
    expect(parseTree('\n│\n')).toBeNull()
    expect(parseTree('a\n    b\n  c')).toBeNull()
    expect(parseTree('  a\nb')).toBeNull()
    expect(parseTree('# note\n  a')).toBeNull()
    expect(parseTree('a\n'.repeat(MAX_TREE_LINES + 1))).toBeNull()
  })
})

describe('treeRows and treeKey', () => {
  const nodes = parseTree('a/\n  b/\n    c/\n      d\ne')!
  const keys = (folds: [string, boolean][] = []): string[] => treeRows(nodes, new Map(folds)).map((r) => r.key)
  it('opens two levels until told otherwise', () => {
    expect(keys()).toEqual(['0', '0.0', '0.0.0', '1'])
    expect(keys([['0.0.0', true]])).toEqual(['0', '0.0', '0.0.0', '0.0.0.0', '1'])
    expect(keys([['0', false]])).toEqual(['0', '1'])
  })
  it('moves, folds and opens', () => {
    const rows = treeRows(nodes, new Map())
    expect(treeKey('ArrowDown', rows, '0')).toEqual({ cursor: '0.0' })
    expect(treeKey('ArrowUp', rows, '0')).toBeNull()
    expect(treeKey('ArrowDown', rows, '1')).toBeNull()
    expect(treeKey('ArrowLeft', rows, '0')).toEqual({ cursor: '0', fold: false })
    expect(treeKey('ArrowLeft', rows, '0.0.0')).toEqual({ cursor: '0.0' })
    expect(treeKey('ArrowRight', rows, '0.0.0')).toEqual({ cursor: '0.0.0', fold: true })
    expect(treeKey('ArrowRight', rows, '0')).toEqual({ cursor: '0.0' })
    expect(treeKey('ArrowRight', rows, '1')).toEqual({ cursor: '1' })
    expect(treeKey('ArrowLeft', rows, null)).toEqual({ cursor: '0', fold: false })
    expect(treeKey('Enter', rows, '0')).toBeNull()
  })
})

describe('withoutSentTrees', () => {
  const md = '**By extension**\n\n| a |\n\n**Contents**\n\n```tree\na/\n  b\n```\n\n> note'
  it('drops a tree the content already has', () => {
    expect(withoutSentTrees(md, 'a/\n  b\n\n## README')).toBe('**By extension**\n\n| a |\n\n\n> note')
  })
  it('keeps any other', () => {
    expect(withoutSentTrees(md, 'x')).toBe(md)
    expect(withoutSentTrees(md, undefined)).toBe(md)
  })
})

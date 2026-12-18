import { describe, expect, it } from 'vitest'
import type { Described } from '@shared/protocol'
import { explainRows, explainSummary, explainTitle, inBatches, itemName, rowValue } from './explain'

const fmt = { bytes: (n: number) => `${n}B`, time: (ms: number) => `t${ms}` }

const described = (patch: Partial<Described> = {}): Described => ({
  path: 'C:\\p\\a.txt',
  kind: 'file',
  describer: 'generic',
  version: '1',
  stamp: '1|2',
  facts: { summary: 'Text Document · 18 bytes', rows: [] },
  ...patch,
})

describe('explain viewer facts', () => {
  it('formats a row: text, bytes with the exact count, times', () => {
    expect(rowValue({ label: 'Type', value: 'Text' }, fmt)).toBe('Text')
    expect(rowValue({ label: 'Size', value: '', bytes: 18 }, fmt)).toBe('18 bytes')
    expect(rowValue({ label: 'Size', value: '', bytes: 2048 }, fmt)).toBe(`2048B (${(2048).toLocaleString()} bytes)`)
    expect(rowValue({ label: 'Modified', value: '', time: 5 }, fmt)).toBe('t5')
  })

  it('puts the rows under the kind’s heading, a photo’s under Image and Camera without duplicates', () => {
    const d = described({
      path: 'C:\\p\\x.jpg',
      describer: 'image',
      facts: { summary: 'JPEG image · 2 MB', rows: [{ label: 'Type', value: 'JPEG image' }, { label: 'Size', value: '', bytes: 10 }] },
      image: { make: 'FUJIFILM', model: 'X-T5', width: 7728, height: 5152, fileSize: 10, modified: '2024-08-14 18:32:00' },
    })
    const rows = explainRows(d, fmt)
    expect(rows.map((r) => `${r.section}/${r.label}`)).toEqual(['File/Type', 'File/Size', 'Image/Dimensions', 'Camera/Camera'])
    expect(rows.find((r) => r.label === 'Camera')?.value).toBe('FUJIFILM X-T5')
    expect(explainRows(described({ kind: 'folder', facts: { summary: '', rows: [{ label: 'Files', value: '3' }] } }), fmt)[0].section).toBe('Folder')
    expect(explainRows(described({ kind: 'item', facts: { summary: '', rows: [{ label: 'Provider', value: 'Registry' }] } }), fmt)[0].section).toBe('Item')
  })

  it('summarizes a photo by its size, camera and date', () => {
    const d = described({ facts: { summary: 'JPEG image', rows: [] }, image: { make: 'FUJIFILM', model: 'X-T5', pixelWidth: 7728, pixelHeight: 5152, date: '2024:08:14 18:32:05' } })
    const s = explainSummary(d)
    expect(s.startsWith('JPEG image · ')).toBe(true)
    expect(s).toContain('FUJIFILM X-T5')
    expect(s.endsWith('2024-08-14 18:32')).toBe(true)
    expect(explainSummary(described())).toBe('Text Document · 18 bytes')
  })

  it('titles one path, several in a folder, several from anywhere', () => {
    expect(explainTitle(['C:\\p\\a.txt'])).toBe('C:\\p\\a.txt')
    expect(explainTitle(['C:\\p\\a.txt', 'C:\\P\\b.txt'])).toBe('2 items in C:\\p')
    expect(explainTitle(['C:\\p\\a.txt', 'D:\\q\\b.txt'])).toBe('2 items')
    expect(itemName('C:\\p\\a.txt')).toBe('a.txt')
  })

  it('runs tasks at most n at a time, every one even when some fail', async () => {
    let running = 0
    let most = 0
    const done: number[] = []
    await inBatches(7, 3, async (i) => {
      running++
      most = Math.max(most, running)
      await new Promise((r) => setTimeout(r, 2))
      running--
      if (i === 2) throw new Error('fails')
      done.push(i)
    })
    expect(most).toBe(3)
    expect(done.sort()).toEqual([0, 1, 3, 4, 5, 6])
    await inBatches(0, 3, () => Promise.reject(new Error('never')))
  })
})

import { describe, expect, it } from 'vitest'
import { createDropReplay, type DragDom, type ReplayInit } from './dragDrop'

interface Fake {
  name: string
}

/** Two elements side by side: x < 100 is "left", the rest "right". */
function fakeDom() {
  const left: Fake = { name: 'left' }
  const right: Fake = { name: 'right' }
  const events: string[] = []
  const asked: [number, number][] = []
  const dom: DragDom<Fake, { path: string }> = {
    elementAt: (x, y) => {
      asked.push([x, y])
      return x < 100 ? left : right
    },
    makeFile: (path) => ({ path }),
    dispatch: (target, type, init: ReplayInit<Fake, { path: string }>) => {
      const files = init.files.map((f) => f.path).join('|')
      events.push(`${type}@${target.name}${init.relatedTarget !== undefined ? `>${init.relatedTarget?.name ?? 'null'}` : ''}${init.shiftKey ? '+shift' : ''}${type === 'drop' ? ` ${files}` : ''}`)
      return !refuse.has(target.name)
    },
  }
  const refuse = new Set<string>()
  return { dom, events, asked, refuse }
}

describe('drop replay', () => {
  it('replays a native drag as DOM drag events on the element under the pointer, in CSS pixels', async () => {
    const f = fakeDom()
    const replay = createDropReplay(f.dom, { scale: () => 1.5, shiftDown: async () => false })
    await replay.handle({ type: 'enter', paths: ['C:\\a.txt', 'D:\\b c\\d'], position: { x: 30, y: 15 } })
    await replay.handle({ type: 'over', position: { x: 60, y: 15 } })
    await replay.handle({ type: 'over', position: { x: 300, y: 150 } })
    await replay.handle({ type: 'drop', paths: ['C:\\a.txt', 'D:\\b c\\d'], position: { x: 300, y: 150 } })
    expect(f.asked[0]).toEqual([20, 10])
    expect(f.asked.at(-1)).toEqual([200, 100])
    expect(f.events).toEqual([
      'dragenter@left',
      'dragover@left',
      'dragover@left',
      'dragleave@left>right',
      'dragenter@right',
      'dragover@right',
      'dragover@right',
      'drop@right C:\\a.txt|D:\\b c\\d',
    ])
  })

  it('knows the path of each file it handed out, and only those', async () => {
    const f = fakeDom()
    const replay = createDropReplay(f.dom, { scale: () => 1, shiftDown: async () => false })
    let dropped: { path: string }[] = []
    f.dom.dispatch = (_t, type, init) => {
      if (type === 'drop') dropped = init.files
      return true
    }
    await replay.handle({ type: 'drop', paths: ['C:\\x\\y.zip'], position: { x: 1, y: 1 } })
    expect(dropped.map((d) => replay.pathOf(d))).toEqual(['C:\\x\\y.zip'])
    expect(replay.pathOf({ path: 'C:\\x\\y.zip' })).toBe('')
  })

  it('sends dragleave with no related element when the drag leaves the window', async () => {
    const f = fakeDom()
    const replay = createDropReplay(f.dom, { scale: () => 1, shiftDown: async () => false })
    await replay.handle({ type: 'enter', paths: ['C:\\a'], position: { x: 1, y: 1 } })
    await replay.handle({ type: 'leave' })
    await replay.handle({ type: 'leave' })
    expect(f.events).toEqual(['dragenter@left', 'dragover@left', 'dragleave@left>null'])
  })

  it('passes Shift as the events shiftKey, read when each event happens', async () => {
    const f = fakeDom()
    let shift = false
    const replay = createDropReplay(f.dom, { scale: () => 1, shiftDown: async () => shift })
    await replay.handle({ type: 'enter', paths: ['C:\\a'], position: { x: 1, y: 1 } })
    shift = true
    await replay.handle({ type: 'drop', paths: ['C:\\a'], position: { x: 1, y: 1 } })
    expect(f.events).toEqual(['dragenter@left', 'dragover@left', 'dragover@left+shift', 'drop@left+shift C:\\a'])
  })

  it('ends with dragleave instead of drop where the last dragover was not accepted, as a browser does', async () => {
    const f = fakeDom()
    f.refuse.add('right')
    const replay = createDropReplay(f.dom, { scale: () => 1, shiftDown: async () => false })
    await replay.handle({ type: 'enter', paths: ['C:\\a'], position: { x: 200, y: 1 } })
    await replay.handle({ type: 'drop', paths: ['C:\\a'], position: { x: 200, y: 1 } })
    expect(f.events).toEqual(['dragenter@right', 'dragover@right', 'dragover@right', 'dragleave@right>null'])
  })

  it('handles events in order even when they arrive while one is still being handled', async () => {
    const f = fakeDom()
    const replay = createDropReplay(f.dom, { scale: () => 1, shiftDown: () => new Promise((r) => setTimeout(() => r(false), 5)) })
    const a = replay.handle({ type: 'enter', paths: ['C:\\a'], position: { x: 1, y: 1 } })
    const b = replay.handle({ type: 'drop', paths: ['C:\\a'], position: { x: 200, y: 1 } })
    await Promise.all([a, b])
    expect(f.events).toEqual(['dragenter@left', 'dragover@left', 'dragleave@left>right', 'dragenter@right', 'dragover@right', 'drop@right C:\\a'])
  })
})

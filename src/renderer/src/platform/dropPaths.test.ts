import { describe, expect, it, vi } from 'vitest'
import { createPathLookup, refuseStrayDrops, type WebviewMessaging } from './dropPaths'

/** A fake chrome.webview whose host answers each request with `answer(files)`, or never when it gives null. */
function fakeWebview(answer: (objects: unknown[]) => unknown[] | null) {
  let listener: (ev: { data: unknown }) => void = () => {}
  const posted: unknown[] = []
  const webview: WebviewMessaging = {
    addEventListener: (_type, l) => (listener = l),
    postMessageWithAdditionalObjects: (message, objects) => {
      posted.push(message)
      const paths = answer(objects)
      if (paths) queueMicrotask(() => listener({ data: { pcPaths: Number(String(message).slice('pcPaths:'.length)), paths } }))
    },
  }
  return { webview, posted, send: (data: unknown) => listener({ data }) }
}

const file = (name: string): File => new File(['x'], name)

describe('createPathLookup', () => {
  it('gives each File its path in order, "" where the host has none', async () => {
    const w = fakeWebview((objs) => objs.map((f) => ((f as File).name === 'mail.msg' ? '' : `C:\\d\\${(f as File).name}`)))
    const lookup = createPathLookup(w.webview)
    expect(await lookup([file('a.txt'), file('mail.msg')])).toEqual(['C:\\d\\a.txt', ''])
    expect(await lookup([file('b.txt')])).toEqual(['C:\\d\\b.txt'])
    expect(w.posted).toEqual(['pcPaths:1', 'pcPaths:2'])
  })

  it('matches answers by id and ignores other messages', async () => {
    const w = fakeWebview(() => null)
    const lookup = createPathLookup(w.webview)
    const first = lookup([file('a')])
    const second = lookup([file('b')])
    w.send('some string')
    w.send({ pcPaths: 99, paths: ['x'] })
    w.send({ pcPaths: 2, paths: ['C:\\b', 7] })
    w.send({ pcPaths: 1, paths: [] })
    expect(await second).toEqual(['C:\\b'])
    expect(await first).toEqual([''])
  })

  it('gives no paths without WebView2, and after a timeout when no answer comes', async () => {
    expect(await createPathLookup(undefined)([file('a')])).toEqual([''])
    vi.useFakeTimers()
    try {
      const p = createPathLookup(fakeWebview(() => null).webview, 100)([file('a'), file('b')])
      vi.advanceTimersByTime(100)
      expect(await p).toEqual(['', ''])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('refuseStrayDrops', () => {
  const setup = () => {
    const handlers = new Map<string, (ev: DragEvent) => void>()
    refuseStrayDrops({ addEventListener: ((type: string, h: (ev: DragEvent) => void) => handlers.set(type, h)) as Window['addEventListener'] })
    const fire = (type: string, types: string[], prevented = false) => {
      const ev = { defaultPrevented: prevented, dataTransfer: { types, dropEffect: 'copy' }, preventDefault: vi.fn() }
      handlers.get(type)!(ev as unknown as DragEvent)
      return ev
    }
    return fire
  }

  it('refuses files nothing took, so WebView2 does not open them', () => {
    const fire = setup()
    const over = fire('dragover', ['Files'])
    expect(over.preventDefault).toHaveBeenCalled()
    expect(over.dataTransfer.dropEffect).toBe('none')
    expect(fire('drop', ['Files']).preventDefault).toHaveBeenCalled()
  })

  it('leaves drops a panel took, and drags of text, alone', () => {
    const fire = setup()
    const taken = fire('dragover', ['Files'], true)
    expect(taken.preventDefault).not.toHaveBeenCalled()
    expect(taken.dataTransfer.dropEffect).toBe('copy')
    expect(fire('dragover', ['text/plain']).preventDefault).not.toHaveBeenCalled()
    expect(fire('drop', ['Files'], true).preventDefault).not.toHaveBeenCalled()
  })
})

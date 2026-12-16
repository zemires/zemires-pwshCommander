// File drops for the Tauri prototype (Task 7 of docs/design/plans/2026-12-16-tauri-prototype.md).
//
// With `dragDropEnabled` (the default) wry registers its own OLE drop target on the window, so the page
// never sees an HTML drag from outside: Tauri reports `enter/over/drop/leave` with the paths and a
// physical position instead. This replays them as DOM drag events on the element under the pointer, with
// a DataTransfer holding a File per path, so Panel.tsx and Terminal.tsx keep their own drop handling.
// `pathOf` gives back the path of a File it made (window.pc.pathForFile).
//
// What the native event does not carry: the source's allowed effects (every drop is offered as `all`),
// virtual files without a path (Outlook attachments: Chromium wrote them to %TEMP%, wry does not) and
// the modifier keys (Shift is read from the keyboard state at each event).

/** Tauri's DragDropEvent, positions in physical pixels relative to the webview. */
export type NativeDrag =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' }

export interface ReplayInit<E, F> {
  files: F[]
  clientX: number
  clientY: number
  shiftKey: boolean
  /** Only on dragleave: the element the pointer went to (null: out of the window). */
  relatedTarget?: E | null
}

/** The DOM, injectable for tests. `dispatch` returns true when a handler accepted the event (preventDefault). */
export interface DragDom<E, F> {
  elementAt(x: number, y: number): E | null
  makeFile(path: string): F
  dispatch(target: E, type: 'dragenter' | 'dragover' | 'dragleave' | 'drop', init: ReplayInit<E, F>): boolean
}

export interface DropReplay<F> {
  handle(e: NativeDrag): Promise<void>
  pathOf(file: F): string
}

export function createDropReplay<E, F extends object>(
  dom: DragDom<E, F>,
  env: { scale: () => number; shiftDown: () => Promise<boolean> },
): DropReplay<F> {
  const paths = new WeakMap<F, string>()
  let files: F[] = []
  let current: E | null = null
  let accepted = false
  let queue: Promise<void> = Promise.resolve()

  const setFiles = (list: string[]): void => {
    files = list.map((p) => {
      const f = dom.makeFile(p)
      paths.set(f, p)
      return f
    })
  }

  /** Moves to the element under the point (leave/enter as needed), then sends dragover there. */
  const over = (x: number, y: number, shiftKey: boolean): void => {
    const el = dom.elementAt(x, y)
    const init = { files, clientX: x, clientY: y, shiftKey }
    if (el !== current) {
      if (current) dom.dispatch(current, 'dragleave', { ...init, relatedTarget: el })
      current = el
      accepted = false
      if (el) dom.dispatch(el, 'dragenter', init)
    }
    accepted = el ? dom.dispatch(el, 'dragover', init) : false
  }

  const step = async (e: NativeDrag): Promise<void> => {
    if (e.type === 'leave') {
      if (current) dom.dispatch(current, 'dragleave', { files, clientX: 0, clientY: 0, shiftKey: false, relatedTarget: null })
      current = null
      return
    }
    const shiftKey = await env.shiftDown()
    const s = env.scale() || 1
    const x = e.position.x / s
    const y = e.position.y / s
    if (e.type === 'enter' || e.type === 'drop') setFiles(e.paths)
    over(x, y, shiftKey)
    if (e.type !== 'drop' || !current) return
    const init = { files, clientX: x, clientY: y, shiftKey }
    if (accepted) dom.dispatch(current, 'drop', init)
    else dom.dispatch(current, 'dragleave', { ...init, relatedTarget: null })
    current = null
  }

  return {
    handle: (e) => (queue = queue.then(() => step(e)).catch((err: unknown) => console.warn('tauri: drop:', err))),
    pathOf: (file) => paths.get(file) ?? '',
  }
}

const leaf = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

/** The browser side: elementFromPoint, a DataTransfer per event, synthetic DragEvents. */
export const browserDragDom: DragDom<Element, File> = {
  elementAt: (x, y) => document.elementFromPoint(x, y),
  makeFile: (path) => new File([], leaf(path)),
  dispatch: (target, type, init) => {
    const dt = new DataTransfer()
    for (const f of init.files) dt.items.add(f)
    // A script-made DataTransfer keeps effectAllowed 'none' whatever is set (Chromium), which would refuse
    // every drop in Panel.tsx: an own property shadows the prototype's accessor.
    Object.defineProperty(dt, 'effectAllowed', { value: 'all', configurable: true })
    const ev = new DragEvent(type, {
      bubbles: true,
      cancelable: type !== 'dragleave',
      composed: true,
      clientX: init.clientX,
      clientY: init.clientY,
      shiftKey: init.shiftKey,
      relatedTarget: init.relatedTarget ?? null,
      dataTransfer: dt,
    })
    return !target.dispatchEvent(ev)
  },
}

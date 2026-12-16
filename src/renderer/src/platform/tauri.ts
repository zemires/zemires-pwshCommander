// window.pc for the Tauri prototype (docs/design/plans/2026-12-16-tauri-prototype.md).
// Members are ported task by task into `ported`; every other member is a stub that warns once.
import { mergeConfig } from '@shared/config'
import { parseLastPaths, type PcApi } from '@shared/ipc'

/** Members that return nothing: their stub only warns (a rejected promise would be unhandled). */
const VOID_MEMBERS = new Set<string>([
  'activateSession',
  'ptyWrite',
  'ptyResize',
  'setSelection',
  'saveLastPaths',
  'startDrag',
  'dropEnd',
  'agentCancel',
  'agentReset',
  'agentToolResult',
  'agentSetCaps',
  'agentGithubCancel',
])

const warned = new Set<string>()

function notPorted(name: string): void {
  if (warned.has(name)) return
  warned.add(name)
  console.warn(`tauri: ${name} not ported`)
}

/** The stand-in for a member not ported yet. */
export function stubMember(name: string): (...args: unknown[]) => unknown {
  // onPtyData, onEvent, onUpdate, onAgent: subscribe to nothing.
  if (/^on[A-Z]/.test(name)) return () => () => {}
  if (name === 'pathForFile') return () => ''
  if (VOID_MEMBERS.has(name)) return () => notPorted(name)
  return () => {
    notPorted(name)
    return Promise.reject(new Error(`tauri: ${name} not ported`))
  }
}

/** What store.init() needs to render: defaults until Task 4/5 port sessions and files. */
const ported: Partial<PcApi> = {
  getConfig: async () => mergeConfig({}),
  lastPaths: async () => parseLastPaths({}),
  start: async () => ({ home: '', configPath: '', id: 1 }),
}

export function createTauriApi(): PcApi {
  return new Proxy(ported, {
    get: (target, name) => (typeof name === 'string' && !(name in target) ? stubMember(name) : Reflect.get(target, name)),
  }) as PcApi
}

/** Sets window.pc; called by main.tsx before the store starts, only inside Tauri. */
export function installTauriApi(): void {
  window.pc = createTauriApi()
}

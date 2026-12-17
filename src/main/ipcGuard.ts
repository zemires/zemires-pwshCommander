// Defense in depth for IPC from the renderer: who may call, and what the arguments must look like.
// Pure (no Electron imports), so it is unit-tested in ipcGuard.test.ts.

import { parseAgentConfig, parseDock, type Capabilities } from '../shared/agent'
import { DROP_CHUNK } from '../shared/drop'
import { DEFAULT_CONFIG, parseSyntaxTheme, parseToolbarStyle, type Config } from '../shared/config'
import {
  OVERWRITE_ANSWERS,
  type BridgeOp,
  type FileHead,
  type IconRequest,
  type OverwriteAnswer,
  type PanelSnapshot,
  type PcDialogValues,
  type PsColorToken,
  type PsColors,
} from '../shared/protocol'
import { MEDIA_SCHEME, type MediaKind } from '../shared/media'
import type { ViewerContent } from '../shared/ipc'

/** A call whose arguments do not have the expected shape. */
export class IpcArgError extends TypeError {}

/**
 * The bridge ops the renderer may send through `IPC.request`. `icons`, `shellMenu` and `overwrite` are not
 * among them: main sends those itself (shellMenu needs the HWND and screen pixels only main knows; overwrite
 * goes to the session that asked, through IPC.overwriteAnswer).
 */
export const RENDERER_OPS = ['list', 'drives', 'read', 'dirSize', 'run', 'cd', 'media', 'jobStop', 'clipboard', 'find', 'help', 'agentCaps', 'checkScript', 'hotlistFolders', 'hotlistItems', 'fonts'] as const satisfies readonly BridgeOp[]
export type RendererOp = (typeof RENDERER_OPS)[number]

export function rendererOp(v: unknown): RendererOp {
  if (typeof v === 'string' && (RENDERER_OPS as readonly string[]).includes(v)) return v as RendererOp
  throw new IpcArgError(`Bridge op not allowed: ${String(v)}`)
}

/** An integer in [min, max]. */
export function int(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new IpcArgError(`Expected an integer in ${min}..${max}`)
  return v
}

/** A finite number (window coordinates). */
export function num(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new IpcArgError('Expected a finite number')
  return v
}

export function str(v: unknown): string {
  if (typeof v !== 'string') throw new IpcArgError('Expected a string')
  return v
}

export function optStr(v: unknown): string | undefined {
  return v === undefined || v === null ? undefined : str(v)
}

export function optBool(v: unknown): boolean | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw new IpcArgError('Expected a boolean')
  return v
}

export function strArray(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new IpcArgError('Expected an array of strings')
  return v
}

/** A drive-qualified (C:\…) or UNC (\\server\share…) path. */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/]+)/

/** File-system paths to drag out of the window: 1..10 000 absolute Windows paths. */
export function absPaths(v: unknown): string[] {
  const a = strArray(v)
  if (a.length === 0 || a.length > 10_000) throw new IpcArgError('Expected 1..10000 paths')
  for (const p of a) if (!ABSOLUTE_PATH.test(p) || p.includes('\0')) throw new IpcArgError(`Not an absolute path: ${p}`)
  return a
}

/** A chunk of a dropped virtual file (IPC.dropWrite): bytes, at most DROP_CHUNK. */
export function chunk(v: unknown): Uint8Array {
  if (!(v instanceof Uint8Array) || v.byteLength > DROP_CHUNK) throw new IpcArgError(`Expected at most ${DROP_CHUNK} bytes`)
  return v
}

/** A dropped virtual file's name as the source app gave it (main makes it safe): 1..1000 characters. */
export function droppedName(v: unknown): string {
  const s = str(v)
  if (s.length === 0 || s.length > 1000) throw new IpcArgError('Expected a file name of 1..1000 characters')
  return s
}

/** An answer to an overwrite question (IPC.overwriteAnswer). */
export function overwriteAnswer(v: unknown): OverwriteAnswer {
  if (typeof v === 'string' && (OVERWRITE_ANSWERS as readonly string[]).includes(v)) return v as OverwriteAnswer
  throw new IpcArgError(`Not an overwrite answer: ${String(v)}`)
}

/** The id of an overwrite question: the bridge's guid ("N" format, 32 hex digits). */
export function askId(v: unknown): string {
  const s = str(v)
  if (!/^[0-9a-f]{32}$/.test(s)) throw new IpcArgError('Not a question id')
  return s
}

/** The ops a plugin's form sends to the session that showed it (IPC.dialogRequest). */
export const DIALOG_OPS = ['dialogPreview', 'dialogOk', 'dialogClose'] as const satisfies readonly BridgeOp[]
export type DialogOp = (typeof DIALOG_OPS)[number]

export function dialogOp(v: unknown): DialogOp {
  if (typeof v === 'string' && (DIALOG_OPS as readonly string[]).includes(v)) return v as DialogOp
  throw new IpcArgError(`Dialog op not allowed: ${String(v)}`)
}

/** A dialog op's arguments: the dialog's id, values of plain strings, numbers and booleans, and asJob; nothing else is passed on. */
export function dialogArgs(v: unknown): { dialog: string; values: PcDialogValues; asJob: boolean } {
  const o = obj(v)
  const dialog = str(o.dialog)
  if (!/^[0-9a-f]{1,64}$/.test(dialog)) throw new IpcArgError('Not a dialog id')
  const values: PcDialogValues = {}
  if (o.values !== undefined) {
    for (const [k, x] of Object.entries(obj(o.values))) {
      if (typeof x !== 'string' && typeof x !== 'boolean' && !(typeof x === 'number' && Number.isFinite(x))) throw new IpcArgError(`Bad value for ${k}`)
      values[k] = x
    }
  }
  return { dialog, values, asJob: optBool(o.asJob) ?? false }
}

/** A plain object (not null, not an array). */
export function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new IpcArgError('Expected an object')
  return v as Record<string, unknown>
}

/** A string of at most max characters. */
function boundedStr(v: unknown, max: number, what: string): string {
  const s = str(v)
  if (s.length > max) throw new IpcArgError(`${what} is too long`)
  return s
}

const MEDIA_KINDS: readonly string[] = ['image', 'video', 'audio']
const PS_COLOR_TOKENS: readonly string[] = ['command', 'comment', 'keyword', 'string', 'operator', 'variable', 'parameter', 'type', 'number', 'member']
/** The viewer reads at most 4 MB of a file; UTF-16 text of that size and some room. */
const VIEWER_TEXT_MAX = 16 * 1024 * 1024

function bool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new IpcArgError('Expected a boolean')
  return v
}

/**
 * What an F3 viewer moved into its own window shows: text (a read op's FileHead) or media from a pcmedia:
 * URL (nothing else may load there), and the syntax colours. Unknown fields are dropped.
 */
export function viewerContent(v: unknown): ViewerContent {
  const o = obj(v)
  const title = boundedStr(o.title, 32768, 'The title')
  let head: FileHead | null = null
  if (o.head !== null && o.head !== undefined) {
    const h = obj(o.head)
    const text = h.text === null || h.text === undefined ? null : boundedStr(h.text, VIEWER_TEXT_MAX, 'The text')
    head = { path: boundedStr(h.path, 32768, 'The path'), size: num(h.size), truncated: bool(h.truncated), binary: bool(h.binary), text }
  }
  let media: ViewerContent['media'] = null
  if (o.media !== null && o.media !== undefined) {
    const m = obj(o.media)
    if (typeof m.kind !== 'string' || !MEDIA_KINDS.includes(m.kind)) throw new IpcArgError('Unknown media kind')
    const url = boundedStr(m.url, 65536, 'The media URL')
    if (!url.startsWith(`${MEDIA_SCHEME}://file/`)) throw new IpcArgError('Media must come from the pcmedia: scheme')
    media = { kind: m.kind as MediaKind, url, size: num(m.size) }
  }
  if (!head && !media) throw new IpcArgError('The viewer has nothing to show')
  let psColors: PsColors | null = null
  if (o.psColors !== null && o.psColors !== undefined) {
    psColors = {}
    for (const [k, x] of Object.entries(obj(o.psColors))) {
      if (PS_COLOR_TOKENS.includes(k)) psColors[k as PsColorToken] = boundedStr(x, 64, 'A colour')
    }
  }
  return {
    title,
    provider: boundedStr(o.provider ?? '', 256, 'The provider'),
    ...(o.content === true ? { content: true } : {}),
    head,
    media,
    find: boundedStr(o.find ?? '', 4096, 'The find text'),
    syntax: parseSyntaxTheme(o.syntax),
    psColors,
  }
}

/** A new terminal tab's start command (New-PcSession), typed once the session is ready; none when undefined. */
export function optCommand(v: unknown): string | undefined {
  return v === undefined || v === null ? undefined : boundedStr(v, 32768, 'The command')
}

/** The id of a tool call the agent waits on (the model's own id, 1–200 characters). */
export function callId(v: unknown): string {
  const s = boundedStr(v, 200, 'Call id')
  if (s === '') throw new IpcArgError('Empty call id')
  return s
}

/** An API key or token to store ('' deletes it). */
export const secretValue = (v: unknown): string => boundedStr(v, 10_000, 'Secret')

/** The panel and session state sent with a chat message. */
export const agentContext = (v: unknown): string => boundedStr(v, 50_000, 'Context')

/** The capability blocks for the system prompt (agentSetCaps): three strings, extra fields dropped. */
export function agentCaps(v: unknown): Capabilities {
  const o = obj(v)
  return {
    cmdlets: boundedStr(o.cmdlets, 100_000, 'Cmdlets'),
    commands: boundedStr(o.commands, 100_000, 'Commands'),
    actions: boundedStr(o.actions, 100_000, 'Actions'),
  }
}

/** A tool result or chat message from the renderer. */
export const agentText = (v: unknown): string => boundedStr(v, 1_000_000, 'Text')

/** Terminal size in character cells. */
export const cells = (v: unknown): number => int(v, 1, 10_000)

export function panelSnapshot(v: unknown): PanelSnapshot {
  const o = obj(v)
  return {
    dir: str(o.dir),
    provider: str(o.provider),
    selected: strArray(o.selected),
    cursor: o.cursor === null ? null : str(o.cursor),
  }
}

const ICON_KINDS: readonly string[] = ['ext', 'dir', 'path']

export function iconRequests(v: unknown): IconRequest[] {
  if (!Array.isArray(v)) throw new IpcArgError('Expected an array of icon requests')
  return v.map((x) => {
    const o = obj(x)
    const kind = str(o.kind)
    if (!ICON_KINDS.includes(kind)) throw new IpcArgError(`Unknown icon kind: ${kind}`)
    return { key: str(o.key), path: str(o.path), kind: kind as IconRequest['kind'] }
  })
}

/**
 * A config patch keeps only known settings whose value has the default's type (mergeConfig clamps the
 * ranges when the file is read).
 */
export function configPatch(v: unknown): Partial<Config> {
  const o = obj(v)
  const out: Record<string, unknown> = {}
  for (const [k, def] of Object.entries(DEFAULT_CONFIG)) {
    if (!(k in o)) continue
    const x = o[k]
    if (k === 'agent') {
      obj(x)
      out[k] = parseAgentConfig(x)
      continue
    }
    if (k === 'agentDock' && parseDock(x) !== x) throw new IpcArgError(`Invalid value for ${k}`)
    if (k === 'toolbarStyle' && parseToolbarStyle(x) !== x) throw new IpcArgError(`Invalid value for ${k}`)
    if (k === 'syntaxTheme' && parseSyntaxTheme(x) !== x) throw new IpcArgError(`Invalid value for ${k}`)
    const ok = Array.isArray(def) ? Array.isArray(x) && x.every((s) => typeof s === 'string') : typeof x === typeof def
    if (!ok) throw new IpcArgError(`Invalid value for ${k}`)
    out[k] = x
  }
  return out as Partial<Config>
}

/** A URL without its query and fragment, for comparing the page a frame shows. */
function base(u: URL): string {
  return `${u.protocol}//${u.host}${u.pathname}`
}

/**
 * Whether a frame URL is the app's own page: the dev server's origin under HMR, else exactly the packaged
 * renderer's index.html (a file: URL).
 */
export function isAppUrl(url: string | undefined, app: { devUrl?: string; fileUrl: string }): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    if (app.devUrl) return u.origin === new URL(app.devUrl).origin
    return u.protocol === 'file:' && base(u).toLowerCase() === base(new URL(app.fileUrl)).toLowerCase()
  } catch {
    return false
  }
}

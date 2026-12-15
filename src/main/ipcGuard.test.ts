import { describe, expect, it } from 'vitest'
import * as v from './ipcGuard'
import { DROP_CHUNK } from '../shared/drop'

const fileUrl = 'file:///C:/Program%20Files/pwshCommander/resources/app.asar/out/renderer/index.html'

describe('IPC sender check', () => {
  it('accepts only the built index.html when there is no dev server', () => {
    expect(v.isAppUrl(fileUrl, { fileUrl })).toBe(true)
    expect(v.isAppUrl(`${fileUrl}#x`, { fileUrl })).toBe(true)
    expect(v.isAppUrl('file:///C:/Users/x/evil.html', { fileUrl })).toBe(false)
    expect(v.isAppUrl('https://example.com/', { fileUrl })).toBe(false)
    expect(v.isAppUrl(undefined, { fileUrl })).toBe(false)
    expect(v.isAppUrl('', { fileUrl })).toBe(false)
  })

  it('accepts the dev server origin under HMR, and nothing else', () => {
    const app = { fileUrl, devUrl: 'http://localhost:5173' }
    expect(v.isAppUrl('http://localhost:5173/', app)).toBe(true)
    expect(v.isAppUrl('http://localhost:5173/index.html?t=1', app)).toBe(true)
    expect(v.isAppUrl('http://localhost:5174/', app)).toBe(false)
    expect(v.isAppUrl('https://example.com/', app)).toBe(false)
    expect(v.isAppUrl(fileUrl, app)).toBe(false)
  })
})

describe('IPC argument shapes', () => {
  it('viewerContent: text or pcmedia: media, known colour tokens only', () => {
    const head = { path: 'C:\\a.ps1', size: 3, truncated: false, binary: false, text: 'abc' }
    expect(
      v.viewerContent({ title: 'C:\\a.ps1', provider: 'FileSystem', head, media: null, find: 'b', syntax: 'vs', psColors: { command: '\x1b[93m', evil: 'x' }, extra: 1 }),
    ).toEqual({
      title: 'C:\\a.ps1',
      provider: 'FileSystem',
      head,
      media: null,
      find: 'b',
      syntax: 'vs',
      psColors: { command: '\x1b[93m' },
    })
    const media = { kind: 'image', url: 'pcmedia://file/C%3A%5Ca.png?v=1', size: 10 }
    expect(v.viewerContent({ title: 'a.png', head: null, media, syntax: 'nope' })).toEqual({
      title: 'a.png',
      provider: '',
      head: null,
      media,
      find: '',
      syntax: 'powershell',
      psColors: null,
    })
    expect(() => v.viewerContent({ title: 'a.png', media: { ...media, url: 'file:///C:/a.png' } })).toThrow(/pcmedia/)
    expect(() => v.viewerContent({ title: 'a.png', media: { ...media, kind: 'pdf' } })).toThrow(v.IpcArgError)
    expect(() => v.viewerContent({ title: 'a' })).toThrow(/nothing to show/)
    expect(() => v.viewerContent({ title: 'a.png', provider: 1, media })).toThrow(v.IpcArgError)
    expect(() => v.viewerContent({ title: 'a', head: { ...head, binary: 'no' } })).toThrow(v.IpcArgError)
  })

  it('takes an optional start command of at most 32768 characters', () => {
    expect(v.optCommand(undefined)).toBeUndefined()
    expect(v.optCommand('Get-Date')).toBe('Get-Date')
    expect(() => v.optCommand(1)).toThrow()
    expect(() => v.optCommand('x'.repeat(32769))).toThrow(/too long/)
  })

  it('dialogOp: only the dialog ops, with a dialog id and plain values', () => {
    expect(v.dialogOp('dialogPreview')).toBe('dialogPreview')
    expect(v.dialogOp('dialogOk')).toBe('dialogOk')
    expect(v.dialogOp('dialogClose')).toBe('dialogClose')
    expect(() => v.dialogOp('run')).toThrow(v.IpcArgError)
    expect(v.dialogArgs({ dialog: 'a1b2c3d4e5f6', values: { A: 'x', B: true, N: 2 }, asJob: true })).toEqual({
      dialog: 'a1b2c3d4e5f6',
      values: { A: 'x', B: true, N: 2 },
      asJob: true,
    })
    expect(v.dialogArgs({ dialog: 'a1b2c3d4e5f6' })).toEqual({ dialog: 'a1b2c3d4e5f6', values: {}, asJob: false })
    expect(() => v.dialogArgs({ dialog: 'x y' })).toThrow(v.IpcArgError)
    expect(() => v.dialogArgs({ dialog: 42 })).toThrow(v.IpcArgError)
    expect(() => v.dialogArgs({ dialog: 'a1b2c3d4e5f6', values: { A: { nested: 1 } } })).toThrow(v.IpcArgError)
    expect(() => v.dialogArgs({ dialog: 'a1b2c3d4e5f6', values: ['x'] })).toThrow(v.IpcArgError)
    // A script or command of its own never reaches the bridge through these ops.
    expect(v.dialogArgs({ dialog: 'a1b2c3d4e5f6', script: 'rm -r C:\\' })).toEqual({ dialog: 'a1b2c3d4e5f6', values: {}, asJob: false })
  })

  it('allows only the renderer bridge ops', () => {
    expect(v.rendererOp('list')).toBe('list')
    expect(v.rendererOp('run')).toBe('run')
    expect(() => v.rendererOp('shellMenu')).toThrow(v.IpcArgError)
    expect(() => v.rendererOp('icons')).toThrow(v.IpcArgError)
    expect(() => v.rendererOp('toString')).toThrow(v.IpcArgError)
    expect(() => v.rendererOp(1)).toThrow(v.IpcArgError)
    // Answers go through IPC.overwriteAnswer, to the session that asked.
    expect(() => v.rendererOp('overwrite')).toThrow(v.IpcArgError)
  })

  it('checks overwrite answers and question ids', () => {
    expect(v.overwriteAnswer('overwriteAll')).toBe('overwriteAll')
    expect(v.overwriteAnswer('cancel')).toBe('cancel')
    expect(() => v.overwriteAnswer('yes')).toThrow(v.IpcArgError)
    expect(() => v.overwriteAnswer(undefined)).toThrow(v.IpcArgError)
    const id = '0123456789abcdef0123456789abcdef'
    expect(v.askId(id)).toBe(id)
    expect(() => v.askId('x')).toThrow(v.IpcArgError)
    expect(() => v.askId(`${id}\n`)).toThrow(v.IpcArgError)
    expect(() => v.askId(42)).toThrow(v.IpcArgError)
  })

  it('checks numbers and strings', () => {
    expect(v.cells(80)).toBe(80)
    expect(() => v.cells(0)).toThrow()
    expect(() => v.cells(1.5)).toThrow()
    expect(() => v.int('1')).toThrow()
    expect(() => v.int(-1)).toThrow()
    expect(v.num(-3.5)).toBe(-3.5)
    expect(() => v.num(Number.NaN)).toThrow()
    expect(() => v.str(1)).toThrow()
    expect(v.optStr(undefined)).toBeUndefined()
    expect(v.optBool(null)).toBeUndefined()
    expect(() => v.optBool('yes')).toThrow()
    expect(v.strArray(['a', 'b'])).toEqual(['a', 'b'])
    expect(() => v.strArray(['a', 1])).toThrow()
    expect(() => v.strArray('a')).toThrow()
    expect(() => v.obj([])).toThrow()
    expect(() => v.obj(null)).toThrow()
  })

  it('accepts only absolute Windows paths to drag out', () => {
    expect(v.absPaths(['C:\\a.txt', 'd:/x', '\\\\srv\\share\\f'])).toEqual(['C:\\a.txt', 'd:/x', '\\\\srv\\share\\f'])
    expect(() => v.absPaths([])).toThrow()
    expect(() => v.absPaths(['a.txt'])).toThrow()
    expect(() => v.absPaths(['\\rooted'])).toThrow()
    expect(() => v.absPaths(['C:rel'])).toThrow()
    expect(() => v.absPaths(['\\\\?\\C:\\x'])).toThrow()
    expect(() => v.absPaths(['C:\\a\0b'])).toThrow()
    expect(() => v.absPaths('C:\\a')).toThrow()
  })

  it('checks chunks and names of dropped virtual files', () => {
    const c = new Uint8Array(10)
    expect(v.chunk(c)).toBe(c)
    expect(v.chunk(Buffer.from('x'))).toBeInstanceOf(Uint8Array)
    expect(() => v.chunk(new Uint8Array(DROP_CHUNK + 1))).toThrow()
    expect(() => v.chunk('abc')).toThrow()
    expect(() => v.chunk([1, 2])).toThrow()
    expect(v.droppedName('a.pdf')).toBe('a.pdf')
    expect(() => v.droppedName('')).toThrow()
    expect(() => v.droppedName('x'.repeat(1001))).toThrow()
  })

  it('checks panel snapshots and icon requests', () => {
    const snap = { dir: 'C:\\', provider: 'FileSystem', selected: ['C:\\a'], cursor: null }
    expect(v.panelSnapshot({ ...snap, extra: 1 })).toEqual(snap)
    expect(() => v.panelSnapshot({ ...snap, selected: [1] })).toThrow()
    expect(v.iconRequests([{ key: '.txt', path: 'a.txt', kind: 'ext' }])).toEqual([{ key: '.txt', path: 'a.txt', kind: 'ext' }])
    expect(() => v.iconRequests([{ key: '.txt', path: 'a.txt', kind: 'exe' }])).toThrow()
  })

  it('keeps only known config settings of the right type', () => {
    expect(v.configPatch({ showHidden: true, unknown: 'x', hotlist: ['C:\\'] })).toEqual({ showHidden: true, hotlist: ['C:\\'] })
    expect(() => v.configPatch({ showHidden: 'yes' })).toThrow()
    expect(() => v.configPatch({ hotlist: [1] })).toThrow()
  })

  it('checks agent call ids, secrets and context sizes', () => {
    expect(() => v.callId('')).toThrow()
    expect(() => v.callId('x'.repeat(201))).toThrow()
    expect(v.callId('call_1')).toBe('call_1')
    expect(v.secretValue('')).toBe('')
    expect(() => v.secretValue('x'.repeat(10_001))).toThrow()
    expect(() => v.agentContext('x'.repeat(50_001))).toThrow()
    expect(v.agentContext('ok')).toBe('ok')
  })

  it('checks the capability blocks the renderer hands to the agent', () => {
    const caps = { cmdlets: 'Copy-PcItem …', commands: 'zip — Zip', actions: 'copy — Copy' }
    expect(v.agentCaps(caps)).toEqual(caps)
    expect(v.agentCaps({ ...caps, extra: 1 })).toEqual(caps)
    expect(() => v.agentCaps(null)).toThrow()
    expect(() => v.agentCaps({ ...caps, actions: 3 })).toThrow()
    expect(() => v.agentCaps({ cmdlets: 'x', commands: 'y' })).toThrow()
    expect(() => v.agentCaps({ ...caps, cmdlets: 'x'.repeat(100_001) })).toThrow()
  })

  it('parses the agent settings instead of storing them raw', () => {
    expect(v.configPatch({ agent: { providers: 'x', maxSteps: 900 } }).agent).toMatchObject({ providers: [], maxSteps: 50 })
    expect(v.configPatch({ agentDock: 'bottom', agentSize: 0.5 })).toEqual({ agentDock: 'bottom', agentSize: 0.5 })
    expect(() => v.configPatch({ agentDock: 'left' })).toThrow()
    expect(() => v.configPatch({ agent: [] })).toThrow()
  })

  it('accepts only the known toolbar styles', () => {
    expect(v.configPatch({ toolbarStyle: 'iconText' })).toEqual({ toolbarStyle: 'iconText' })
    expect(() => v.configPatch({ toolbarStyle: 'big' })).toThrow()
  })

  it('accepts only the known syntax themes', () => {
    expect(v.configPatch({ syntaxTheme: 'vs' })).toEqual({ syntaxTheme: 'vs' })
    expect(() => v.configPatch({ syntaxTheme: 'monokai' })).toThrow()
  })
})

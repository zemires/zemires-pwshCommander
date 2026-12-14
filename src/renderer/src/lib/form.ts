// Plugin forms (Show-PcDialog): the values a form starts with, numbers, and its keys.
import type { PcDialogField, PcDialogFieldType, PcDialogValues } from '@shared/protocol'

const clamp = (n: number, f: PcDialogField): number => Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, n))

const inBounds = (n: number, f: PcDialogField): boolean => n >= (f.min ?? -Infinity) && n <= (f.max ?? Infinity)

/** A value that fits its field (type, options, bounds). */
function fits(v: unknown, f: PcDialogField): boolean {
  switch (f.type) {
    case 'bool':
      return typeof v === 'boolean'
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) && inBounds(v, f)
    case 'choice':
      return typeof v === 'string' && (f.options ?? []).includes(v)
    default:
      return typeof v === 'string'
  }
}

/**
 * Each field's value from `saved` (what the form had before another dialog covered it) when it fits the field,
 * else its default when that fits the field's type, else an empty value of that type.
 */
export function initialValues(fields: readonly PcDialogField[], saved?: PcDialogValues): PcDialogValues {
  const values: PcDialogValues = {}
  for (const f of fields) {
    if (saved && fits(saved[f.name], f)) {
      values[f.name] = saved[f.name]
      continue
    }
    const d = f.default
    switch (f.type) {
      case 'bool':
        values[f.name] = typeof d === 'boolean' ? d : false
        break
      case 'number':
        values[f.name] = clamp(typeof d === 'number' && Number.isFinite(d) ? d : 0, f)
        break
      case 'choice': {
        const options = f.options ?? []
        values[f.name] = typeof d === 'string' && options.includes(d) ? d : (options[0] ?? '')
        break
      }
      default:
        values[f.name] = typeof d === 'string' ? d : ''
    }
  }
  return values
}

/**
 * A number field's text as a number; null when it is not a number or outside the field's bounds (the field shows
 * as invalid and OK waits). A comma is the decimal separator when the text has no point (German, French…).
 */
export function numberValue(text: string, f: PcDialogField): number | null {
  let t = text.trim()
  if (t === '') return null
  if (!t.includes('.')) t = t.replace(',', '.')
  const n = Number(t)
  return Number.isFinite(n) && inBounds(n, f) ? n : null
}

/** The first number field whose text (by field name) is not a valid number, or null. */
export function invalidNumber(fields: readonly PcDialogField[], texts: Record<string, string>): PcDialogField | null {
  return fields.find((f) => f.type === 'number' && numberValue(texts[f.name] ?? '', f) === null) ?? null
}

/**
 * Previews of one form, one at a time: each one holds a runspace of the listing pool for up to 10 s, so typing
 * must not start more. A request while one runs waits; only the newest waiting one runs next. stop() (the form
 * closed) drops it and every later request.
 */
export class PreviewGate<V> {
  private running = false
  private stopped = false
  private next: { v: V } | null = null

  constructor(private readonly run: (v: V) => Promise<void>) {}

  request(v: V): void {
    if (this.stopped) return
    if (this.running) this.next = { v }
    else this.start(v)
  }

  stop(): void {
    this.stopped = true
    this.next = null
  }

  private start(v: V): void {
    this.running = true
    void this.run(v)
      .catch(() => undefined)
      .finally(() => {
        this.running = false
        const n = this.next
        this.next = null
        if (n && !this.stopped) this.start(n.v)
      })
  }
}

export interface KeyLike {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
}

/**
 * What a key does in a form, given the focused field's type (null: a button or the preview): Enter is OK
 * (Ctrl+Enter in a multi-line field, where Enter is a new line), Shift+Enter runs it as a job when the
 * dialog offers that, Esc cancels.
 */
export function formKey(k: KeyLike, type: PcDialogFieldType | null, job: boolean): 'ok' | 'job' | 'cancel' | null {
  if (k.key === 'Escape') return 'cancel'
  if (k.key !== 'Enter' || k.altKey) return null
  if (k.shiftKey) return job && !k.ctrlKey && type !== 'multiline' ? 'job' : null
  if (type === 'multiline') return k.ctrlKey ? 'ok' : null
  return 'ok'
}

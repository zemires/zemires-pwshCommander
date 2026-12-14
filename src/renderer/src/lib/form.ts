// Plugin forms (Show-PcDialog): the values a form starts with, numbers, and its keys.
import type { PcDialogField, PcDialogFieldType, PcDialogValues } from '@shared/protocol'

const clamp = (n: number, f: PcDialogField): number => Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, n))

/** Each field's default when it fits the field's type, else an empty value of that type. */
export function initialValues(fields: readonly PcDialogField[]): PcDialogValues {
  const values: PcDialogValues = {}
  for (const f of fields) {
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

/** A number field's text as a number within its bounds; null when it is not a number. */
export function numberValue(text: string, f: PcDialogField): number | null {
  const t = text.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) ? clamp(n, f) : null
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

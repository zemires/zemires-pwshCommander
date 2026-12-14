import { useEffect, useMemo, useRef, useState } from 'react'
import type { DialogPreview, PcDialogField, PcDialogValues } from '@shared/protocol'
import { store, type Dialog } from './store'
import { Mn, accelOf, handleAccel } from './Accel'
import { formKey, initialValues, numberValue } from './lib/form'

/** How long typing must pause before the preview runs again. */
const PREVIEW_DELAY = 300

/**
 * A plugin's form (Show-PcDialog): its fields, a live preview from the plugin's -Preview (run in the background
 * lane, debounced; a newer one wins) and OK, which types the plugin's command in the session. Keys: Tab moves,
 * Enter is OK (Ctrl+Enter in a multi-line field), Shift+Enter runs it as a job when the plugin allows it,
 * Esc cancels, Alt+<letter> reaches a field whose label has an &.
 */
export function FormDialog({ d }: { d: Extract<Dialog, { kind: 'form' }> }): React.JSX.Element {
  const a = d.form
  const e = a.e
  const [values, setValues] = useState<PcDialogValues>(() => initialValues(e.fields))
  const [numbers, setNumbers] = useState<Record<string, string>>(() =>
    Object.fromEntries(e.fields.filter((f) => f.type === 'number').map((f) => [f.name, String(initialValues([f])[f.name])])),
  )
  const [preview, setPreview] = useState<DialogPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const root = useRef<HTMLFormElement>(null)
  const key = useMemo(() => JSON.stringify(values), [values])

  useEffect(() => {
    root.current?.querySelector<HTMLElement>('input, select, textarea, button')?.focus()
  }, [])

  useEffect(() => {
    if (!e.preview) return
    const n = ++seq.current
    const t = setTimeout(() => {
      setBusy(true)
      store
        .formPreview(a, values)
        .then((p) => {
          if (n !== seq.current) return
          setPreview(p)
          setError(null)
        })
        .catch((err: Error) => {
          if (n !== seq.current) return
          setError(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
        })
        .finally(() => n === seq.current && setBusy(false))
    }, PREVIEW_DELAY)
    return () => clearTimeout(t)
    // `key` stands for values; `a` and `e` do not change while the dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const set = (name: string, v: string | number | boolean): void => setValues((x) => ({ ...x, [name]: v }))
  const ok = (asJob: boolean): void => store.formOk(a, values, asJob)
  const cancel = (): void => store.formCancel(a)
  const typeOf = (el: EventTarget | null): PcDialogField['type'] | null => {
    const name = el instanceof HTMLElement ? el.dataset.field : undefined
    return e.fields.find((f) => f.name === name)?.type ?? null
  }

  return (
    <form
      ref={root}
      className="pcform"
      onSubmit={(ev) => {
        ev.preventDefault()
        ok(false)
      }}
      onKeyDown={(ev) => {
        if (handleAccel(ev)) return
        // Buttons handle Enter themselves (Cancel, Browse); the rest follows the form's keys.
        if (ev.key === 'Enter' && ev.target instanceof HTMLButtonElement) return
        const what = formKey(ev, typeOf(ev.target), e.job)
        if (!what) {
          // A multi-line field takes Enter as a new line; keep it from submitting the form.
          if (ev.key === 'Enter' && typeOf(ev.target) !== 'multiline') ev.preventDefault()
          return
        }
        ev.preventDefault()
        ev.stopPropagation()
        if (what === 'cancel') cancel()
        else ok(what === 'job')
      }}
    >
      <div className="pcform-fields">
        {e.fields.map((f) => (
          <Field
            key={f.name}
            f={f}
            value={values[f.name]}
            numberText={numbers[f.name]}
            onChange={(v) => set(f.name, v)}
            onNumber={(text) => {
              setNumbers((x) => ({ ...x, [f.name]: text }))
              const n = numberValue(text, f)
              if (n !== null) set(f.name, n)
            }}
          />
        ))}
      </div>
      {e.preview && (
        <div className={`pcform-preview${busy ? ' is-busy' : ''}`} aria-live="polite">
          {error ? (
            <p className="pcform-error">{error}</p>
          ) : preview && preview.rows.length > 0 ? (
            <table>
              <thead>
                <tr>
                  {preview.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, i) => (
                  <tr key={i}>
                    {r.map((c, j) => (
                      <td key={j}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="pcform-empty">{preview ? 'Nothing to preview.' : 'Preview…'}</p>
          )}
          {preview?.more && !error && <p className="pcform-more">Showing the first {preview.rows.length}.</p>}
        </div>
      )}
      <div className="dialog-actions">
        {e.job && (
          <>
            <button type="button" className="btn btn-ghost" title="Run in the background (Shift+Enter)" onClick={() => ok(true)}>
              As job <kbd>Shift+Enter</kbd>
            </button>
            <span className="spacer" />
          </>
        )}
        <button type="button" className="btn" onClick={cancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          {e.ok}
        </button>
      </div>
    </form>
  )
}

function Field({
  f,
  value,
  numberText,
  onChange,
  onNumber,
}: {
  f: PcDialogField
  value: string | number | boolean | undefined
  numberText: string | undefined
  onChange: (v: string | number | boolean) => void
  onNumber: (text: string) => void
}): React.JSX.Element {
  const accel = accelOf(f.label) || undefined
  const common = { 'data-field': f.name, 'data-accel': accel, spellCheck: false }
  if (f.type === 'bool') {
    return (
      <label className="pcform-check">
        <span />
        <span className="pcform-check-box">
          <input type="checkbox" className="checkbox" checked={value === true} onChange={(ev) => onChange(ev.target.checked)} {...common} />
          <Mn>{f.label}</Mn>
        </span>
      </label>
    )
  }
  let control: React.JSX.Element
  switch (f.type) {
    case 'choice':
      control = (
        <select className="input" value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)} {...common}>
          {(f.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      )
      break
    case 'number': {
      const n = numberValue(numberText ?? '', f)
      control = (
        <input
          className={`input${n === null ? ' is-invalid' : ''}`}
          inputMode="decimal"
          value={numberText ?? ''}
          onChange={(ev) => onNumber(ev.target.value)}
          title={f.min !== undefined || f.max !== undefined ? `${f.min ?? '…'} to ${f.max ?? '…'}` : undefined}
          {...common}
        />
      )
      break
    }
    case 'multiline':
      control = <textarea className="input pcform-multiline" rows={4} value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)} {...common} />
      break
    case 'path':
      control = (
        <span className="pcform-path">
          <input className="input" value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)} {...common} />
          <button
            type="button"
            className="btn"
            title={f.folder ? 'Choose a folder' : 'Choose a file'}
            onClick={() => void store.browsePath(f.folder === true, String(value ?? '')).then((p) => p !== null && onChange(p))}
          >
            Browse…
          </button>
        </span>
      )
      break
    default:
      control = <input className="input" value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)} {...common} />
  }
  return (
    <label className="pcform-row">
      <Mn>{f.label}</Mn>
      {control}
    </label>
  )
}

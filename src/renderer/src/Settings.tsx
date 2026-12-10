import { useEffect, useRef, useState } from 'react'
import { LIMITS, type Config } from '@shared/config'
import { store } from './store'

type FontKeys =
  | 'listFontFamily'
  | 'listFontSize'
  | 'showIcons'
  | 'showHidden'
  | 'deleteToRecycleBin'
  | 'terminalFontFamily'
  | 'terminalFontSize'
  | 'terminalLineHeight'
type Draft = Pick<Config, FontKeys>
type NumKey = 'listFontSize' | 'terminalFontSize' | 'terminalLineHeight'

/**
 * Number input that lets you type freely ("1" on the way to "17") and only applies values inside
 * the limits; on blur it shows the applied value again.
 */
function NumberField(props: {
  value: number
  limits: readonly [number, number]
  step: number
  unit: string
  onValue: (v: number) => void
}): React.JSX.Element {
  const { value, limits, step, unit, onValue } = props
  const [text, setText] = useState(String(value))
  const [lo, hi] = limits
  return (
    <>
      <input
        className="input input-num"
        type="number"
        min={lo}
        max={hi}
        step={step}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const v = Number(e.target.value)
          if (e.target.value !== '' && Number.isFinite(v) && v >= lo && v <= hi) onValue(v)
        }}
        onBlur={() => setText(String(value))}
      />
      <span className="settings-unit">{unit}</span>
    </>
  )
}

const pick = (c: Config): Draft => ({
  listFontFamily: c.listFontFamily,
  listFontSize: c.listFontSize,
  showIcons: c.showIcons,
  showHidden: c.showHidden,
  deleteToRecycleBin: c.deleteToRecycleBin,
  terminalFontFamily: c.terminalFontFamily,
  terminalFontSize: c.terminalFontSize,
  terminalLineHeight: c.terminalLineHeight,
})

const SUGGESTED = ['Stack Sans Text', 'Caskaydia Cove', 'CaskaydiaCove Nerd Font', 'Cascadia Code', 'Cascadia Mono', 'Consolas', 'Segoe UI', 'Segoe UI Variable', 'Arial']

interface LocalFont {
  family: string
}

/** Installed font families via the Local Font Access API, when Chromium grants it. */
async function installedFonts(): Promise<string[]> {
  const q = (window as unknown as { queryLocalFonts?: () => Promise<LocalFont[]> }).queryLocalFonts
  if (!q) return []
  try {
    const fonts = await q()
    return [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

export function Settings({ close }: { close: () => void }): React.JSX.Element {
  // Snapshot taken once when the dialog opens; Cancel restores it.
  const [original] = useState<Draft>(() => pick(store.get().config))
  const [draft, setDraft] = useState<Draft>(original)
  const [fonts, setFonts] = useState<string[]>(SUGGESTED)
  const first = useRef<HTMLInputElement>(null)

  useEffect(() => {
    first.current?.focus()
    void installedFonts().then((list) => list.length && setFonts([...new Set([...SUGGESTED, ...list])]))
  }, [])

  const update = <K extends FontKeys>(key: K, value: Draft[K]): void => {
    const next = { ...draft, [key]: value }
    setDraft(next)
    store.previewConfig(next)
  }

  const numField = (key: NumKey, unit: string, step = 1): React.JSX.Element => (
    <NumberField value={draft[key]} limits={LIMITS[key]} step={step} unit={unit} onValue={(v) => update(key, v)} />
  )

  const cancel = (): void => {
    store.previewConfig(original)
    close()
  }

  const save = (): void => {
    close()
    void store.saveConfig(draft)
  }

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      }}
    >
      <datalist id="font-families">
        {fonts.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>

      <fieldset className="settings-group">
        <legend>File list</legend>
        <label className="settings-row">
          <span>Font</span>
          <input
            ref={first}
            className="input"
            list="font-families"
            placeholder="Stack Sans Text (default)"
            value={draft.listFontFamily}
            spellCheck={false}
            onChange={(e) => update('listFontFamily', e.target.value)}
          />
        </label>
        <label className="settings-row">
          <span>Size</span>
          {numField('listFontSize', 'px')}
        </label>
        <label className="settings-row">
          <span>File icons</span>
          <input type="checkbox" className="checkbox" checked={draft.showIcons} onChange={(e) => update('showIcons', e.target.checked)} />
        </label>
        <label className="settings-row">
          <span>Hidden files and folders</span>
          <input type="checkbox" className="checkbox" checked={draft.showHidden} onChange={(e) => update('showHidden', e.target.checked)} />
        </label>
      </fieldset>

      <fieldset className="settings-group">
        <legend>Operations</legend>
        <label className="settings-check" title="Shift+F8 / Shift+Del always does the opposite.">
          <input
            type="checkbox"
            className="checkbox"
            checked={draft.deleteToRecycleBin}
            onChange={(e) => update('deleteToRecycleBin', e.target.checked)}
          />
          <span>F8/Del deletes to Recycle Bin (Shift=directly)</span>
        </label>
      </fieldset>

      <fieldset className="settings-group">
        <legend>Terminal</legend>
        <label className="settings-row">
          <span>Font</span>
          <input
            className="input"
            list="font-families"
            placeholder="Cascadia Mono (default)"
            value={draft.terminalFontFamily}
            spellCheck={false}
            onChange={(e) => update('terminalFontFamily', e.target.value)}
          />
        </label>
        <label className="settings-row">
          <span>Size</span>
          {numField('terminalFontSize', 'px')}
        </label>
        <label className="settings-row">
          <span>Line height</span>
          {numField('terminalLineHeight', '× font size', 0.05)}
        </label>
      </fieldset>

      <p className="settings-hint">Changes preview live. Keys, custom commands and the hotlist live in config.json.</p>

      <div className="dialog-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            cancel()
            void window.pc.openConfig()
          }}
        >
          Open config.json
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            cancel()
            store.dispatch('about')
          }}
        >
          About
        </button>
        <span className="spacer" />
        <button type="button" className="btn" onClick={cancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          Save
        </button>
      </div>
    </form>
  )
}

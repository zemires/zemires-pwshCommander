// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import type { Dialog } from './store'
import { FIND_VARIABLE, type FindOptions } from './lib/ps'
import { Mn, accelOf, handleAccel } from './Accel'

type Props = { d: Extract<Dialog, { kind: 'find' }>; close: () => void }

const DEPTHS: [number, string][] = [
  [-1, 'all (unlimited depth)'],
  [0, 'current folder only'],
  ...Array.from({ length: 9 }, (_, i): [number, string] => [i + 1, `${i + 1} level${i ? 's' : ''}`]),
]

/** Alt+F7, modelled on Total Commander's Find Files (General tab). Enter starts the search. */
export function FindDialog({ d, close }: Props): React.JSX.Element {
  const [o, setO] = useState<FindOptions>(d.options)
  const [findText, setFindText] = useState(d.options.text !== '')
  const [onlySelected, setOnlySelected] = useState(false)
  const first = useRef<HTMLInputElement>(null)
  const textInput = useRef<HTMLInputElement>(null)
  // Checking "Find text" (Alt+T or a click) moves to the text box once it is enabled.
  const focusText = useRef(false)
  useEffect(() => first.current?.select(), [])
  useEffect(() => {
    if (!findText || !focusText.current) return
    focusText.current = false
    textInput.current?.focus()
    textInput.current?.select()
  }, [findText])

  const set = <K extends keyof FindOptions>(key: K, value: FindOptions[K]): void => setO((x) => ({ ...x, [key]: value }))
  const check = (key: 'nameRegex' | 'archives' | 'caseSensitive' | 'wholeWord' | 'textRegex' | 'notContaining', label: string, disabled = false) => (
    <label className={`find-check${disabled ? ' is-disabled' : ''}`}>
      <input
        type="checkbox"
        className="checkbox"
        checked={o[key]}
        disabled={disabled}
        data-accel={accelOf(label)}
        onChange={(e) => set(key, e.target.checked)}
      />
      <Mn>{label}</Mn>
    </label>
  )

  const submit = (): void => {
    close()
    d.onSubmit({ ...o, text: findText ? o.text : '' }, onlySelected)
  }

  return (
    <form
      className="find"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onKeyDown={(e) => {
        if (handleAccel(e)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <label className="find-row">
        <Mn>Search &for</Mn>
        <input
          ref={first}
          data-accel="f"
          className="input"
          value={o.name}
          placeholder={o.nameRegex ? 'Regular expression; several separated by ;' : '*.txt;*.log  ·  text matches inside names  ·  | excludes: *.cs | *.g.cs'}
          spellCheck={false}
          onChange={(e) => set('name', e.target.value)}
        />
      </label>
      <label className="find-row">
        <Mn>Search &in</Mn>
        <input
          data-accel="i"
          className="input"
          value={onlySelected ? `${d.selected} selected item${d.selected === 1 ? '' : 's'}` : o.paths}
          disabled={onlySelected}
          placeholder="Folders separated by ;"
          spellCheck={false}
          onChange={(e) => set('paths', e.target.value)}
        />
      </label>

      <div className="find-options">
        {check('nameRegex', '&RegEx (names)')}
        <label className={`find-check${d.selected === 0 ? ' is-disabled' : ''}`}>
          <input
            type="checkbox"
            className="checkbox"
            checked={onlySelected}
            disabled={d.selected === 0}
            data-accel="o"
            onChange={(e) => setOnlySelected(e.target.checked)}
          />
          <Mn>&Only search in selected folders/files</Mn>
        </label>
        {check('archives', 'Search archives (&zip, 7z, tar…)')}
        <label className="find-check">
          <Mn>Search in s&ubfolders</Mn>
          <select data-accel="u" className="input find-depth" value={o.depth} onChange={(e) => set('depth', Number(e.target.value))}>
            {DEPTHS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="find-row">
        <label className="find-check">
          <input
            type="checkbox"
            className="checkbox"
            checked={findText}
            data-accel="t"
            onChange={(e) => {
              focusText.current = e.target.checked
              // The text box is about to be disabled: keep the focus inside the dialog.
              if (!e.target.checked && document.activeElement === textInput.current) e.target.focus()
              setFindText(e.target.checked)
            }}
          />
          <Mn>Find &text</Mn>
        </label>
        <input
          ref={textInput}
          className="input"
          value={o.text}
          disabled={!findText}
          spellCheck={false}
          onChange={(e) => set('text', e.target.value)}
        />
      </div>
      <div className="find-options">
        {check('wholeWord', '&Whole words only', !findText)}
        {check('caseSensitive', '&Case sensitive', !findText)}
        {check('textRegex', 'Reg&Ex (text)', !findText)}
        {check('notContaining', 'Find files &NOT containing the text', !findText)}
      </div>

      <p className="settings-hint">
        Results are listed in the terminal and kept in <code>${FIND_VARIABLE}</code>. Ctrl+C stops the search.
      </p>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          Start search
        </button>
      </div>
    </form>
  )
}

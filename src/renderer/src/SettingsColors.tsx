// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Settings → General → File colours (#197): the Set-PcColor rules in effect (keys.ps1 and plugins), each drawn in
// its own style, and the way to add one (the colour dialog, which appends to the user's keys.ps1).
import type { PcColorRule } from '@shared/protocol'
import { store } from './store'
import { useStore } from './useStore'
import { Mn } from './Accel'
import { fileStyleProps } from './lib/decorations'
import { cleanStyle } from './lib/fileColors'

/** Where a rule applies, as text: its -Provider, -Path and -Tag. */
function scopeText(r: PcColorRule): string {
  const s = r.scope
  if (!s) return ''
  return [...s.provider, ...s.path, ...(s.tag ?? []).map((t) => `#${t}`)].join(', ')
}

/** The rule's style in words (the sample shows it too, but dim and colours can be hard to see). */
function styleText(r: PcColorRule): string {
  const st = r.style
  const words: string[] = []
  if (st.c) words.push(st.c === 'default' ? 'no colour' : st.c.replace(/^ansi:/, 'terminal colour '))
  for (const [k, on, off] of [
    ['b', 'bold', 'not bold'],
    ['i', 'italic', 'not italic'],
    ['d', 'dim', 'not dim'],
    ['s', 'struck through', 'not struck through'],
  ] as const) {
    if (st[k] === true) words.push(on)
    else if (st[k] === false) words.push(off)
  }
  return words.join(', ')
}

/** `leave` closes Settings (discarding unsaved changes, as its other buttons that open something do) and runs `run`. */
export function FileColorSettings({ leave }: { leave: (run: () => void) => void }): React.JSX.Element {
  const rules = useStore((s) => s.keysDef?.colors) ?? []
  return (
    <fieldset className="settings-group">
      <legend>File colours</legend>
      {rules.length === 0 ? (
        <p className="settings-hint">No colour rules. Add one here or with "Colour files and folders…" in the command palette; they go into your keys.ps1 (Set-PcColor).</p>
      ) : (
        <ul className="settings-colors" aria-label="Colour rules, later ones win">
          {rules.map((r, i) => {
            const fs = fileStyleProps(cleanStyle(r.style))
            const where = scopeText(r)
            return (
              <li key={i} className="settings-color" title={`${styleText(r)}${where ? ` · only in ${where}` : ''}`}>
                <span className={`settings-color-sample ${fs.className}`} style={fs.style as React.CSSProperties | undefined}>
                  {r.label ?? r.pattern.join(', ')}
                </span>
                <span className="settings-color-style">{styleText(r)}</span>
                {where && <span className="settings-color-scope">{where}</span>}
              </li>
            )
          })}
        </ul>
      )}
      <div className="settings-actions">
        <button type="button" className="btn btn-ghost" data-accel="r" onClick={() => leave(() => store.dispatch('color-items'))}>
          <Mn>Add colou&r rule…</Mn>
        </button>
        <button type="button" className="btn btn-ghost" data-accel="p" onClick={() => leave(() => store.dispatch('editKeys'))}>
          <Mn>O&pen keys.ps1</Mn>
        </button>
      </div>
    </fieldset>
  )
}

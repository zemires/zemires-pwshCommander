// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef } from 'react'
import { store } from './store'

/** Rename in place (Shift+F6): the name with its base selected; Enter renames, Esc or leaving cancels. */
export function RenameInput({ name }: { name: string }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    const dot = name.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : name.length)
  }, [name])
  return (
    <input
      ref={ref}
      className="rename-input"
      defaultValue={name}
      spellCheck={false}
      onMouseDown={(ev) => ev.stopPropagation()}
      onKeyDown={(ev) => {
        ev.stopPropagation()
        if (ev.key === 'Enter') store.commitRename(ev.currentTarget.value.trim())
        else if (ev.key === 'Escape') store.cancelRename()
      }}
      onBlur={() => store.cancelRename()}
    />
  )
}

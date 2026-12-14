// Show-PcList -Actions: keys for one list popup, laid over the keymap while it is open.
import type { ListAction } from '@shared/protocol'
import { normalizeChord } from './keys'

/** The list's actions by normalized chord; a chord that is not one is left out, a later action of a chord wins. */
export function listActionMap(actions: readonly ListAction[] | undefined): Map<string, ListAction> {
  const m = new Map<string, ListAction>()
  for (const a of actions ?? []) {
    const c = normalizeChord(a.chord)
    if (c) m.set(c, a)
  }
  return m
}
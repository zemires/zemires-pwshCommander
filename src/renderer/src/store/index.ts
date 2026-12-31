// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { StoreCore } from './core'
import * as actions from './actions'
import * as busy from './busy'
import * as drops from './drops'
import * as explain from './explain'
import * as agent from './agent'
import * as licence from './licence'
import * as listPopup from './listPopup'
import * as operations from './operations'
import * as forms from './forms'
import * as goto from './goto'
import * as hotlist from './hotlist'
import * as panels from './panels'
import * as sessions from './sessions'
import * as usage from './usage'
import * as viewer from './viewer'
import type { RunTarget } from './types'

export type {
  ContextMenuItem,
  ContextMenuState,
  Dialog,
  ListPopup,
  MenuItem,
  Panel,
  PanelView,
  SessionInfo,
  ColumnPlace,
  Side,
  State,
} from './types'
export { other } from './types'
export { ACTION_TITLES } from './actions'

/** The modules whose `export function name(this: Store, …)` become Store's methods. */
const MODULES = { sessions, busy, licence, panels, usage, hotlist, listPopup, goto, operations, drops, forms, viewer, explain, agent, actions }

/**
 * The modules' exports that are not methods (no `this: Store`): constants, and functions that take the store
 * as an argument. They stay plain exports; store.test.ts checks this list against the sources.
 */
const NOT_METHODS = {
  actions: ['ACTION_TITLES', 'TOOLBAR_STYLE_LABELS', 'createActions', 'toolbarStyleItems'],
  panels: ['FOCUS_RELOAD_GAP', 'keepExisting'],
  viewer: ['viewerRequest'],
} as const satisfies { [K in keyof typeof MODULES]?: readonly (keyof (typeof MODULES)[K])[] }

type Modules = typeof MODULES
/** A module's methods: its exports less NOT_METHODS (by key, so TypeScript never has to resolve them all at once). */
type Methods<K extends keyof Modules> = K extends keyof typeof NOT_METHODS ? Omit<Modules[K], (typeof NOT_METHODS)[K][number]> : Modules[K]

/**
 * The renderer's state and every action. StoreCore holds the state and the shared helpers; the
 * modules hold the rest as functions on `this: Store`, put on StoreBase's prototype below so that
 * `store.load(…)` works. A new module function needs nothing here; a new module is added to MODULES and here.
 */
export type Store = StoreBase &
  Methods<'sessions'> &
  Methods<'busy'> &
  Methods<'licence'> &
  Methods<'panels'> &
  Methods<'usage'> &
  Methods<'hotlist'> &
  Methods<'listPopup'> &
  Methods<'goto'> &
  Methods<'operations'> &
  Methods<'drops'> &
  Methods<'forms'> &
  Methods<'viewer'> &
  Methods<'explain'> &
  Methods<'agent'> &
  Methods<'actions'>

/** The class behind Store; the module functions are added to its prototype below. */
class StoreBase extends StoreCore {
  /** This object with the module methods it has at run time. */
  private get self(): Store {
    return this as unknown as Store
  }

  readonly actions = actions.createActions(this.self)

  protected override onViewerClosed(path: string): void {
    this.self.refreshViewedFolder(path)
  }

  protected override onDialogClosed(): void {
    this.self.startIntro()
    this.self.tellSkill()
  }

  protected override onMessageGone(): void {
    this.self.tellSkill()
  }

  protected override untilFree(script: string): Promise<RunTarget | null> {
    return this.self.whenFree(script)
  }

  protected override lateRunEnded(session: number): void {
    this.self.runNext(session)
  }
}

/** The module functions put on StoreBase's prototype, by name (exported for the unit test). */
export const METHOD_NAMES: string[] = []
for (const [name, mod] of Object.entries(MODULES)) {
  const skip: readonly string[] = NOT_METHODS[name as keyof typeof NOT_METHODS] ?? []
  for (const [key, fn] of Object.entries(mod)) {
    if (skip.includes(key)) continue
    if (typeof fn !== 'function') throw new Error(`store: ${name}.${key} is not a function; add it to NOT_METHODS`)
    if (key in StoreBase.prototype) throw new Error(`store: ${name}.${key} is already a Store member`)
    Object.defineProperty(StoreBase.prototype, key, { value: fn, writable: true, configurable: true })
    METHOD_NAMES.push(key)
  }
}

export const store = new StoreBase() as Store

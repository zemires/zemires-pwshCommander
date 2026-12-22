// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useSyncExternalStore } from 'react'
import { store, type State } from './store'

/** Subscribe to a slice of the store. Return stable references (state objects are replaced, not mutated). */
export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.get()))
}

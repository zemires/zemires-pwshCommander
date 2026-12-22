// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/// <reference types="vite/client" />
import type { PcApi } from '@shared/ipc'

declare global {
  interface Window {
    pc: PcApi
  }
}

export {}

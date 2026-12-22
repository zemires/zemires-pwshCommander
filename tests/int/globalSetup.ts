// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Runs once before the integration test files, which run in parallel: builds what several of them share, so no two
// files build it at the same time.
import { buildMemStoreProject } from './helpers'

export default function setup(): void {
  buildMemStoreProject()
}

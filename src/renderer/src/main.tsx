// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { createRoot } from 'react-dom/client'
import './design-system/tokens.css'
import '@xterm/xterm/css/xterm.css'
import './app.css'
import { App } from './App'
import { ViewerWindow } from './ViewerWindow'
import { store } from './store'

import { installTauriApi } from './platform/tauri'
import { logPageErrors } from './lib/logEvents'

// window.pc: the app's API over Tauri's IPC (platform/tauri.ts), set before the store starts.
installTauriApi()
logPageErrors(window, (e) => window.pc.logEvent('pageError', e))

const root = createRoot(document.getElementById('root')!)
// #viewer: an F3 viewer in a window of its own (src-tauri/src/viewer.rs). It starts no session.
if (location.hash === '#viewer') root.render(<ViewerWindow />)
else void store.init().then(() => root.render(<App />))

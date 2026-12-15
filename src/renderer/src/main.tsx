import { createRoot } from 'react-dom/client'
import './design-system/tokens.css'
import '@xterm/xterm/css/xterm.css'
import './app.css'
import { App } from './App'
import { ViewerWindow } from './ViewerWindow'
import { store } from './store'

const root = createRoot(document.getElementById('root')!)
// #viewer: an F3 viewer in a window of its own (main's openViewerWindow). It starts no session.
if (location.hash === '#viewer') root.render(<ViewerWindow />)
else void store.init().then(() => root.render(<App />))

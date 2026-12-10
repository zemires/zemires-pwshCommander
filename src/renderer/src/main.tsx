import { createRoot } from 'react-dom/client'
import './design-system/tokens.css'
import '@xterm/xterm/css/xterm.css'
import './app.css'
import { App } from './App'
import { store } from './store'

void store.init().then(() => {
  createRoot(document.getElementById('root')!).render(<App />)
})
